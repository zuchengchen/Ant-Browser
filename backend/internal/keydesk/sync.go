package keydesk

import (
	"ant-chrome/backend/internal/keydesk/store"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

func (c *Client) loop() {
	t := time.NewTicker(1200 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-t.C:
		case <-c.wake:
		}
		c.mu.Lock()
		if c.v != nil && !c.lockIfIdle() && c.status.State != "paused" && !c.busy {
			c.synchronize()
		}
		c.mu.Unlock()
	}
}

// Check between pages too. A first download can outlast the idle timeout.
func (c *Client) lockIfIdle() bool {
	excess := time.Since(c.lastUse) - time.Duration(c.status.Minutes)*time.Minute
	if c.status.Minutes <= 0 || excess <= 0 {
		return false
	}
	if !c.warning {
		c.warning = true
		c.emit("key:locking", true)
	}
	if excess <= 3*time.Second {
		return false
	}
	c.drop("locked", "", false)
	c.report()
	return true
}

func (c *Client) call(unlock bool) rpc {
	return func(ctx context.Context, op string, b store.DesktopBatch, out any) error {
		r, h, err := c.request(ctx, "POST", "/api/desktop/"+op, encode(b), c.auth, unlock)
		if err != nil {
			return err
		}
		if r.Status == 200 {
			if err := json.Unmarshal([]byte(r.Body), out); err != nil {
				return err
			}
			if op == "pull" && unlock && c.v != nil {
				// Re-negotiate after every unlock. Older servers can merge an
				// offline verdict onto different credentials as a disjoint edit.
				supported := h.Get("X-Key-Login-Result") == "1"
				if supported && !c.v.loginResultSync {
					c.signal()
				}
				c.v.loginResultSync = supported
			}
			return nil
		}
		if b.LoginResult && r.Status == 400 && c.v != nil {
			// A downgraded server rejects the new field. Pull capabilities
			// again before retrying. Never resend this as an ordinary edit.
			c.v.loginResultSync = false
		}
		if r.Status == 401 || r.Status == 403 {
			if unlock {
				c.deny(h)
			}
			return errSession
		}
		var failure struct {
			Error    string                `json:"error"`
			Conflict store.DesktopConflict `json:"conflict"`
		}
		_ = json.Unmarshal([]byte(r.Body), &failure)
		if r.Status == 409 {
			switch failure.Error {
			case "desktop_reset":
				return store.ErrDesktopReset
			case "desktop_conflict":
				return &failure.Conflict
			}
		}
		if r.Status >= 500 {
			return errOffline
		}
		return fmt.Errorf("网站未确认操作（HTTP %d）", r.Status)
	}
}
func (c *Client) synchronize() {
	// A write made during an in-flight pull needs the *next* exchange.
	if round := c.loginSync; round != nil {
		c.loginSync = nil
		defer close(round)
	}
	v := c.v
	epoch := c.epoch
	previous, from, pending := c.status.State, v.cursor.Seq, c.status.Pending
	recovery := v.get("recovery")
	if recovery != "" && recovery != "needed" {
		// Keep the preview read-only. Recheck authorization even when no
		// edits can be sent and no business changes can be applied.
		r, h, e := c.request(c.ctx, "GET", "/api/session", "", c.auth, true)
		if e == nil && (r.Status == 401 || r.Status == 403) {
			c.deny(h)
			c.report()
		}
		return
	}
	c.busy = true
	defer func() { c.busy = false }()
	// Keep the error and retry controls visible while an automatic retry
	// is in flight. Resume progress only once a page actually commits.
	if c.status.State != "online" && c.status.State != "recovery" && !c.status.Initializing {
		c.status.State = "syncing"
		c.report()
	}
	var err error
	if recovery == "" {
		err = c.exchange()
		if c.epoch != epoch {
			if c.ctx.Err() == nil {
				c.report()
			}
			return
		}
		if errors.Is(err, store.ErrDesktopReset) {
			recovery = "needed"
			err = v.set("recovery", recovery)
		}
	}
	c.dialOffline = errors.Is(err, errDialOffline)
	syncedAt := now()
	if recovery == "" && err == nil && c.status.Initializing {
		// An interrupted download can have many committed pages but no
		// successful sync. Persist readiness before allowing edits, even if
		// resuming at an empty final page after a crash.
		err = v.set("last", syncedAt)
		if err == nil {
			c.status.Initializing = false
			c.change("record", "sync", 0)
		}
	} else if recovery == "" && err == nil && (pending > 0 || from != v.cursor.Seq || time.Now().Unix()%60 == 0) {
		_ = v.set("last", syncedAt)
	}
	if recovery != "" {
		c.status.State = "recovery"
		if err == nil {
			err = v.prepareRecovery(c.ctx, c.call(false))
		}
		if errors.Is(err, errSession) {
			c.deny(nil)
		} else if err != nil {
			c.status.Error = "无法核对网站快照，同步已暂停"
		} else {
			c.status.Error = ""
		}
	} else if err == nil {
		c.status.State = "online"
		c.status.Error = ""
		c.status.Downloads = 0
		c.status.Last = syncedAt
		if previous != "online" || pending > 0 || from != v.cursor.Seq {
			v.log(fmt.Sprintf("已核对变更位置 %d → %d", from, v.cursor.Seq))
		}
		if err := c.verifyMofa(); err != nil && c.v == v {
			v.log("调度核实状态暂时无法保存，将继续重试")
		}
		if c.v == v {
			if err := c.syncMofaInfo(); err != nil {
				v.log("MOFA 读数暂时无法同步，将继续重试")
			}
		}
	} else if errors.Is(err, errOffline) {
		c.status.State = "offline"
		c.status.Error = errOffline.Error()
		if c.status.Initializing {
			c.status.Error = "暂时无法连接 KeyPouch，请检查网络。"
		}
	} else {
		c.status.State = "error"
		c.status.Error = "同步未完成，已保留本地内容，请重试"
		if c.status.Initializing {
			c.status.Error = "本地数据初始化未完成，已保留同步进度。"
		}
	}
	if c.v != nil && c.status.State != previous && c.status.Error != "" {
		v.log(c.status.Error)
	}
	c.report()
}
func (v *vault) log(msg string) {
	// Only fixed messages and counters are allowed here. Audit history is separate.
	_, _ = v.db.Exec("INSERT INTO desk_log(at,message) VALUES(?,?)", now(), msg)
	_, _ = v.db.Exec("DELETE FROM desk_log WHERE seq<=(SELECT max(seq)-256 FROM desk_log)")
}
func (c *Client) exchange() error {
	v, ctx, call := c.v, c.ctx, c.call(true)
	for i := 0; i < 128 && v.cursor.Database != ""; i++ {
		b, err := v.batch(ctx)
		if err != nil {
			return err
		}
		if b.Op == "" {
			break
		}
		var ack struct {
			Confirmed string `json:"confirmed"`
		}
		err = call(ctx, "push", b, &ack)
		var conflict *store.DesktopConflict
		if err != nil && !errors.As(err, &conflict) {
			return err
		}
		if conflict == nil && ack.Confirmed != b.Op {
			return errors.New("未确认操作")
		}
		if err = v.finish(ctx, b, conflict); err != nil {
			return err
		}
	}
	for {
		var page store.DesktopPage
		if err := call(ctx, "pull", store.DesktopBatch{Cursor: v.cursor}, &page); err != nil {
			return err
		}
		if c.lockIfIdle() {
			return errStopped
		}
		if page.Cursor.Database == "" || page.Cursor.Generation == "" || page.More && len(page.Changes) == 0 {
			return store.ErrDesktopReset
		}
		if !c.status.Initializing && len(page.Changes) > 0 {
			c.status.Downloads = len(page.Changes)
			c.report()
		}
		var dirty bool
		if err := v.db.QueryRow("SELECT EXISTS(SELECT 1 FROM desk_dirty)").Scan(&dirty); err != nil {
			return err
		}
		if dirty || page.Cursor != v.cursor || len(page.Changes) > 0 {
			if err := v.applyPage(ctx, page); err != nil {
				return err
			}
			if c.status.Initializing {
				c.status.Imported += int64(len(page.Changes))
				c.status.State = "syncing"
				c.status.Error = ""
				c.report()
			}
		}
		if !page.More {
			return nil
		}
	}
}

const pendingEditSelect = `SELECT op,kind,id,uid,base,next,allow_dup,
 EXISTS(SELECT 1 FROM desk_login_results l WHERE l.op=desk_pending.op) FROM desk_pending`

func scanPendingEdit(rows *sql.Rows, b *store.DesktopBatch) (store.DesktopEdit, error) {
	var e store.DesktopEdit
	var base, next string
	if err := rows.Scan(&b.Op, &e.Kind, &e.ID, &e.UID, &base, &next, &b.AllowDuplicate, &b.LoginResult); err != nil {
		return e, err
	}
	var err error
	if e.Base, err = store.DecodeRow([]byte(base)); err != nil {
		return e, err
	}
	e.Next, err = store.DecodeRow([]byte(next))
	return e, err
}

func (v *vault) batch(ctx context.Context) (store.DesktopBatch, error) {
	b := store.DesktopBatch{Cursor: v.cursor}
	// An unresolved operation blocks its own descendants, not unrelated edits.
	rows, err := v.db.QueryContext(ctx, pendingEditSelect+` WHERE op=(
 SELECT q.op FROM desk_pending q
 WHERE NOT EXISTS(SELECT 1 FROM desk_conflict WHERE op=q.op)
 AND (? OR NOT EXISTS(SELECT 1 FROM desk_login_results l WHERE l.op=q.op))
 AND NOT EXISTS(SELECT 1 FROM desk_pending a JOIN desk_pending b
 ON a.kind=b.kind AND a.id=b.id AND a.seq>b.seq AND a.op<>b.op WHERE a.op=q.op)
 ORDER BY q.seq LIMIT 1) ORDER BY seq`, v.loginResultSync)
	if err != nil {
		return b, err
	}
	defer rows.Close()
	for rows.Next() {
		e, err := scanPendingEdit(rows, &b)
		if err != nil {
			return b, err
		}
		b.Edits = append(b.Edits, e)
	}
	return b, rows.Err()
}

func (v *vault) checkGroupDeleteBatch(ctx context.Context, tx *sql.Tx, op string) error {
	// KeyPouch accepts at most 5,000 edits and 32 MiB in a desktop push.
	const maxEdits, maxBytes = 5000, 32 << 20
	tooLarge := fmt.Errorf("%w: 分组删除超出单次同步上限，请分批处理回收站记录后重试", store.ErrInvalid)
	rows, err := tx.QueryContext(ctx, pendingEditSelect+` WHERE op=? ORDER BY seq`, op)
	if err != nil {
		return err
	}
	defer rows.Close()

	b := store.DesktopBatch{Cursor: v.cursor, Edits: []store.DesktopEdit{}}
	size, count := 0, 0
	for rows.Next() {
		if count == maxEdits {
			return tooLarge
		}
		edit, err := scanPendingEdit(rows, &b)
		if err != nil {
			return err
		}
		if count == 0 {
			size = len(encode(b))
		} else {
			size++ // comma separating two edits
		}
		size += len(encode(edit))
		if size > maxBytes {
			return tooLarge
		}
		count++
	}
	return rows.Err()
}

func (v *vault) finish(ctx context.Context, b store.DesktopBatch, conflict *store.DesktopConflict) error {
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if conflict != nil {
		if err = v.saveConflict(ctx, tx, b.Op, *conflict); err != nil {
			return err
		}
	} else {
		// Replace local provisional history IDs by the canonical history on pull.
		if _, err = tx.ExecContext(ctx, `DELETE FROM history WHERE id<0 AND id IN (SELECT CAST(id AS INTEGER) FROM desktop_journal WHERE op=? AND kind='history')`, b.Op); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "DELETE FROM desk_pending WHERE op=?", b.Op); err != nil {
			return err
		}
	}
	return tx.Commit()
}
func (v *vault) event(ctx context.Context, tx *sql.Tx, body any) error {
	if _, err := tx.ExecContext(ctx, "UPDATE desktop_context SET op=?,actor=?,device=?,kind='',uid='',quiet=0", newID(), v.user.ID, v.device); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO desktop_event(id,user_id,device,at,body) VALUES(?,?,?,?,?)", newID(), v.user.ID, v.device, now(), encode(body)); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, resetContext)
	return err
}
func (v *vault) saveConflict(ctx context.Context, tx *sql.Tx, op string, conflict store.DesktopConflict) error {
	if _, err := tx.ExecContext(ctx, "INSERT OR REPLACE INTO desk_conflict VALUES(?,?,?)", op, encode(conflict), now()); err != nil {
		return err
	}
	return v.event(ctx, tx, map[string]any{"type": "conflict", "op": op, "conflict": conflict})
}
func (v *vault) handleEvent(tx *sql.Tx, data string) error {
	row, err := store.DecodeRow([]byte(data))
	if err != nil {
		return err
	}
	var e struct{ Type, UID, Entity, Profile string }
	if json.Unmarshal([]byte(fmt.Sprint(row["body"])), &e) != nil {
		return store.ErrInvalid
	}
	switch e.Type {
	case "binding":
		if row["device"] == v.device {
			_, err = tx.Exec("INSERT OR REPLACE INTO desk_links VALUES(?,?,?)", number(e.Entity), e.UID, e.Profile)
		}
	case "purge":
		return v.receiveDraftPurge(tx, e.UID)
	}
	return err
}
