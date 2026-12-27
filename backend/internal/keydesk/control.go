package keydesk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

type params struct {
	ID, Entity, Kind, Field, Side, Token, Password, Current, Next string
	IDs                                                           []string
	Minutes, Limit, Offset                                        int
	Choices                                                       map[string]string
}

func (c *Client) Control(action, payload string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var p params
	if payload != "" && json.Unmarshal([]byte(payload), &p) != nil {
		return "", store.ErrInvalid
	}
	if c.ctx.Err() != nil {
		return "", errStopped
	}
	if action == "unlock" && c.v == nil {
		if c.status.State != "locked" {
			return "", errSession
		}
		if err := c.open(p.Password, c.auth.Cookie != ""); err != nil {
			c.openError(err)
			c.report()
			if errors.Is(err, keypouch.ErrDesktopPassword) {
				return "", err
			}
			return "", errors.New(c.status.Error)
		}
		c.report()
		return "{}", nil
	}
	v := c.v
	if action == "activity" && v == nil {
		return "{}", nil
	}
	if v == nil {
		return "", errSession
	}
	if c.status.Initializing {
		switch action {
		case "pause", "resume", "sync", "lock", "password", "activity", "queue", "recovery", "recover":
		default:
			return "", errors.New("请等待首次同步完成")
		}
	}
	// Passive reads from the record panel must not extend the vault's idle timer.
	if action == "localLoginStatus" {
		return c.localLoginStatus(p.ID)
	}
	if action != "queue" && action != "conflicts" {
		c.lastUse = time.Now()
		c.warning = false
	}
	if action == "activity" {
		return "{}", nil
	}
	ctx := c.ctx
	var out any = map[string]any{}
	var err error
	review := v.get("recovery") != ""
	switch action {
	case "password":
		if p.Minutes < 0 || p.Minutes > 1440 {
			return "", store.ErrInvalid
		}
		if err = v.keys.SetPassword(p.Current, p.Next); err != nil {
			return "", errors.New("无法更新本地密码，请检查当前密码")
		}
		c.status.PasswordSet = v.keys.PasswordSet
		if err = v.set("minutes", strconv.Itoa(p.Minutes)); err == nil {
			c.status.Minutes = p.Minutes
		}
	case "lock":
		c.drop("locked", "", false)
	case "queue":
		out, err = v.queue(c.status)
	case "history":
		out, err = v.history(p)
	case "snapshot":
		out, _, err = v.snapshot(ctx, p.ID)
	case "conflicts":
		var items []map[string]any
		items, err = v.conflicts()
		if err == nil && !review {
			var legacy []map[string]any
			legacy, err = c.legacyLoginConflicts(ctx)
			items = append(items, legacy...)
		}
		out = map[string]any{"items": items}
	case "recovery":
		out, err = v.recoveryPreview()
	case "recover":
		if !review || c.busy {
			return "", errStopped
		}
		err = v.recover(ctx, c.call(false), p.Token, p.IDs)
		if err == nil {
			c.status.State = "syncing"
			c.change("record", "sync", 0)
			c.signal()
		}
	case "sync", "pause", "resume":
		v.log(map[string]string{"sync": "手动同步", "pause": "暂停自动同步", "resume": "恢复自动同步"}[action])
		if action == "pause" {
			if review {
				return "", errStopped
			}
			if err = v.set("paused", "1"); err == nil {
				c.epoch++
				c.status.State = "paused"
				c.status.Error = ""
				if c.stopPull != nil {
					c.stopPull()
				}
				if c.stopStream != nil {
					c.stopStream()
				}
			}
		} else {
			if c.status.State == "paused" {
				if err = v.set("paused", ""); err != nil {
					return "", errStopped
				}
				c.status.State = "syncing"
				c.startStream()
			}
			if c.status.Initializing && !review {
				c.status.State = "syncing"
				c.status.Error = ""
			}
			if action == "sync" && !review {
				if err := v.retryMofa(); err != nil {
					return "", errors.New("无法重试待核实的调度状态")
				}
			}
			c.signal()
		}
	default:
		if review {
			return "", errors.New("请先确认网站恢复范围")
		}
		switch action {
		case "resolve":
			if strings.HasPrefix(p.ID, "legacy:") {
				err = c.resolveLegacyLogin(ctx, p)
				c.report()
				if errors.Is(err, errLegacyLogin) || errors.Is(err, errLegacyCache) {
					return "", err
				}
				if err != nil {
					return "", errors.New("未能保存旧版凭据处理结果，请重新核对")
				}
				return "{}", nil
			}
			err = v.resolve(ctx, p)
		case "restore":
			err = v.restore(ctx, p)
		case "purgeDraft":
			if c.status.State != "online" || c.busy || c.status.Pending > 0 || c.status.Conflicts > 0 {
				return "", errors.New("请先联网并处理全部待传和冲突项")
			}
			err = v.purge(ctx, c.call(false), p)
		default:
			return "", store.ErrInvalid
		}
		if err == nil {
			c.change("record", "sync", 0)
			c.signal()
		}
	}
	if errors.Is(err, errSession) {
		c.deny(nil)
	}
	if action != "queue" && action != "history" && action != "snapshot" && action != "conflicts" && action != "recovery" {
		c.report()
	}
	if err != nil {
		if errors.Is(err, errReference) || errors.Is(err, errMailbox) || errors.Is(err, errSession) || errors.Is(err, errOffline) || errors.Is(err, errStaleLoginResult) {
			return "", err
		}
		return "", errors.New("操作未完成，请核对当前版本、权限和连接后重试")
	}
	return encode(out), nil
}

type item struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Entity string `json:"entity"`
	At     string `json:"at"`
	Action string `json:"action"`
	User   string `json:"user"`
	Device string `json:"device"`
}
type snapshot struct {
	item
	Before store.DesktopRow `json:"before"`
	Cached store.DesktopRow `json:"cached,omitempty"`
	After  store.DesktopRow `json:"after"`
}

func (v *vault) queue(status Status) (any, error) {
	rows, err := v.db.Query(`SELECT p.op,p.kind,p.id,coalesce((SELECT at FROM desktop_journal WHERE op=p.op LIMIT 1),'') FROM desk_pending p GROUP BY op ORDER BY min(seq)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pending := []item{}
	for rows.Next() {
		r := item{User: v.user.Username, Device: v.device, Action: "pending"}
		if err = rows.Scan(&r.ID, &r.Kind, &r.Entity, &r.At); err != nil {
			return nil, err
		}
		pending = append(pending, r)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	logs := []map[string]string{}
	if status.Error != "" {
		logs = append(logs, map[string]string{"at": now(), "message": status.Error})
	}
	if status.Last != "" {
		logs = append(logs, map[string]string{"at": status.Last, "message": "最近一次增量同步成功"})
	}
	events, err := v.db.Query("SELECT at,message FROM desk_log ORDER BY seq DESC LIMIT 80")
	if err != nil {
		return nil, err
	}
	defer events.Close()
	for events.Next() {
		var at, msg string
		if err = events.Scan(&at, &msg); err != nil {
			return nil, err
		}
		logs = append(logs, map[string]string{"at": at, "message": msg})
	}
	if err := events.Err(); err != nil {
		return nil, err
	}
	if err := events.Close(); err != nil {
		return nil, err
	}
	scheduling, err := v.mofaQueue()
	return map[string]any{"pending": pending, "logs": logs, "scheduling": scheduling}, err
}

// Show the authoritative timeline, plus local versions not yet represented by
// a server operation. Comparison IDs are opaque, never arbitrary SQL keys.
const timeline = `WITH versions AS (
 SELECT 's:'||token AS ref,kind,id,uid,at,actor,device,op,seq,data FROM desk_archive
 UNION ALL
 SELECT 'l:'||token,kind,id,uid,at,actor,device,op,seq,data FROM desktop_journal j
 WHERE length(op)=32 AND NOT EXISTS(SELECT 1 FROM desk_archive a WHERE a.uid=j.uid AND a.op=j.op)
 UNION ALL
 SELECT 'g:'||token,'record',CAST(record_id AS TEXT),'',at,actor,device,'',0,body FROM desk_legacy_login
) `

func (v *vault) history(p params) (any, error) {
	if p.Limit < 1 || p.Limit > 200 {
		p.Limit = 50
	}
	filter := ` FROM versions j WHERE kind NOT IN ('users','history','record_api_test') AND (?='' OR kind=?) AND (?='' OR id=?)`
	args := []any{p.Kind, p.Kind, p.Entity, p.Entity}
	var total int
	if err := v.db.QueryRow(timeline+"SELECT count(*)"+filter, args...).Scan(&total); err != nil {
		return nil, err
	}
	rows, err := v.db.Query(timeline+`SELECT ref,kind,id,at,coalesce((SELECT username FROM users WHERE id=j.actor),''),device,
 CASE WHEN substr(ref,1,2)='g:' THEN 'legacy_login' WHEN kind='desktop_event' THEN json_extract(json_extract(data,'$.body'),'$.type') WHEN data='null' OR json_extract(data,'$.deleted')=1 OR json_extract(data,'$.deleted_at') IS NOT NULL THEN 'delete' ELSE 'update' END`+filter+" ORDER BY at DESC,seq DESC LIMIT ? OFFSET ?", append(args, p.Limit, max(p.Offset, 0))...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []item{}
	for rows.Next() {
		var i item
		if err = rows.Scan(&i.ID, &i.Kind, &i.Entity, &i.At, &i.User, &i.Device, &i.Action); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	return map[string]any{"items": items, "total": total}, rows.Err()
}
func (v *vault) snapshot(ctx context.Context, id string) (snapshot, string, error) {
	var s snapshot
	var uid, data, prior string
	var seq int64
	s.ID = id
	s.Action = "update"
	if len(id) != 34 {
		return s, "", store.ErrInvalid
	}
	switch id[:2] {
	case "g:":
		s, err := v.legacyLoginSnapshot(ctx, id)
		return s, "", err
	case "s:":
		err := v.db.QueryRow(`SELECT kind,id,uid,at,coalesce((SELECT username FROM users WHERE id=a.actor),''),device,seq,data,coalesce((SELECT data FROM desk_archive b WHERE b.uid=a.uid AND b.seq<a.seq ORDER BY b.seq DESC LIMIT 1),'null') FROM desk_archive a WHERE token=?`, id[2:]).Scan(&s.Kind, &s.Entity, &uid, &s.At, &s.User, &s.Device, &seq, &data, &prior)
		if err != nil {
			return s, "", err
		}
	case "l:":
		var prev int64
		err := v.db.QueryRow(`SELECT seq,coalesce((SELECT seq FROM desktop_journal b WHERE b.uid=a.uid AND b.seq<a.seq ORDER BY b.seq DESC LIMIT 1),0) FROM desktop_journal a WHERE token=?`, id[2:]).Scan(&seq, &prev)
		if err != nil {
			return s, "", err
		}
		e, err := v.st.DesktopVersion(ctx, v.user.ID, seq)
		if err != nil {
			return s, "", err
		}
		s.Kind, s.Entity, s.At, s.User, s.Device, uid, data, prior = e.Kind, e.ID, e.At, v.user.Username, e.Device, e.UID, string(e.Data), "null"
		if prev != 0 {
			b, err := v.st.DesktopVersion(ctx, v.user.ID, prev)
			if err != nil {
				return s, "", err
			}
			prior = string(b.Data)
		}
	default:
		return s, "", store.ErrInvalid
	}
	var err error
	if s.Before, err = store.DecodeRow([]byte(prior)); err != nil {
		return s, "", err
	}
	s.After, err = store.DecodeRow([]byte(data))
	if s.Kind == "desktop_event" {
		var ev struct {
			Type   string
			Change store.DesktopChange
		}
		if json.Unmarshal([]byte(fmt.Sprint(s.After["body"])), &ev) == nil && ev.Type == "recovered" && ev.Change.UID != "" {
			s.Kind, s.Entity, s.At, uid = ev.Change.Kind, ev.Change.ID, ev.Change.At, ev.Change.UID
			s.After, err = store.DecodeRow(ev.Change.Data)
		}
	}
	return s, uid, err
}
func (v *vault) purge(ctx context.Context, call rpc, p params) error {
	s, uid, err := v.snapshot(ctx, p.ID)
	if err != nil || s.Kind != "record_draft" || s.Entity != p.Entity || s.After["deleted"] != 1.0 || s.After["user_id"] != float64(v.user.ID) {
		return store.ErrInvalid
	}
	b := store.DesktopBatch{Cursor: v.cursor, Op: newID(), Edits: []store.DesktopEdit{{Kind: s.Kind, ID: s.Entity, UID: uid, Base: s.After}}}
	var ack struct{ Confirmed string }
	if err = call(ctx, "purge", b, &ack); err != nil {
		return err
	}
	if ack.Confirmed != b.Op {
		return store.ErrConflict
	}
	return nil
}
func (v *vault) restore(ctx context.Context, p params) error {
	if strings.HasPrefix(p.ID, "g:") {
		return store.ErrInvalid
	}
	s, uid, err := v.snapshot(ctx, p.ID)
	if err != nil {
		return err
	}
	row := s.After
	if p.Side == "before" {
		row = s.Before
	} else if p.Side != "after" {
		return store.ErrInvalid
	}
	if row == nil {
		return store.ErrInvalid
	}
	if err = v.checkRestoreReferences(s.Kind, row, p.Field); err != nil {
		return err
	}
	if s.Kind == "record_draft" {
		if row["deleted"] != 0.0 || row["user_id"] != float64(v.user.ID) {
			return store.ErrInvalid
		}
		if raw, ok := row["form"].(string); ok {
			var value any
			if json.Unmarshal([]byte(raw), &value) != nil {
				return store.ErrInvalid
			}
			row["form"] = value
		}
		row["revision"] = 1
		id := newID()
		id = id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
		if v.local("PUT", "/api/drafts/"+id, encode(row)).Status >= 300 {
			return store.ErrInvalid
		}
		return nil
	}
	if s.Kind != "record" && s.Kind != "grp" && s.Kind != "field_def" && s.Kind != "meta" {
		return store.ErrInvalid
	}
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	actual, current, err := store.DesktopHead(ctx, tx, s.Kind, s.Entity)
	if err != nil || actual != uid || current == nil {
		return store.ErrConflict
	}
	if p.Field != "" {
		if s.Kind != "record" {
			return store.ErrInvalid
		}
		if k, ok := strings.CutPrefix(p.Field, "fields."); ok {
			a, e := store.DecodeRow([]byte(fmt.Sprint(current["fields"])))
			b, f := store.DecodeRow([]byte(fmt.Sprint(row["fields"])))
			if e != nil || f != nil || a == nil {
				return store.ErrInvalid
			}
			if val, ok := b[k]; ok {
				a[k] = val
			} else {
				delete(a, k)
			}
			current["fields"] = encode(a)
		} else if strings.Contains(" username prefix group_id password totp_secret deleted_at logged_in refunded login_status ", " "+p.Field+" ") {
			current[p.Field] = row[p.Field]
		} else {
			return store.ErrInvalid
		}
		row = current
	}
	if s.Kind == "record" {
		for _, k := range []string{"created_at", "created_by", "schedulable"} {
			row[k] = current[k]
		}
		row["updated_by"], row["updated_at"], row["version"] = v.user.ID, time.Now().UTC().Format(time.RFC3339), current["version"].(float64)+1
	}
	if _, err = tx.Exec("UPDATE desktop_context SET op=?,actor=?,device=?,kind='',uid=''", newID(), v.user.ID, v.device); err != nil {
		return err
	}
	if _, err = tx.Exec(setKV, "allow_dup", "0"); err != nil {
		return err
	}
	if err = store.WriteDesktopRow(ctx, tx, s.Kind, s.Entity, row); err != nil {
		return err
	}
	if _, err = tx.Exec(resetContext); err != nil {
		return err
	}
	publish, err := v.st.RefreshDesktop(ctx, tx, s.Kind != "record", map[int64]bool{number(s.Entity): true})
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	publish()
	return nil
}

var errReference = errors.New("旧版本中的关联编号已被重新使用，请核对历史并手动选择关联对象")

// A numeric key in a historical snapshot can refer to an earlier branch.
// Detach an ambiguous parent when restoring a draft and never guess which
// current field, group or profit partner an old identifier stands for.
func (v *vault) checkRestoreReferences(kind string, row store.DesktopRow, field string) error {
	if kind != "record" && kind != "record_draft" && kind != "meta" {
		return nil
	}
	data := encode(row)
	if kind == "record_draft" && row["record_id"] != nil {
		var detached bool
		err := v.db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM desktop_head h WHERE kind='record' AND id=?
 AND NOT EXISTS(SELECT 1 FROM desk_archive a WHERE a.kind=h.kind AND a.id=h.id AND a.uid<>h.uid))`, fmt.Sprint(row["record_id"])).Scan(&detached)
		if err != nil {
			return err
		}
		if detached {
			row["record_id"] = nil
			row["base_version"] = nil
		}
	}
	var changed bool
	err := v.db.QueryRow(`WITH refs(kind,id,field) AS (
 SELECT 'grp',json_extract(?1,'$.group_id'),'group_id'
 UNION ALL SELECT 'grp',json_extract(json_extract(?1,'$.form'),'$.group_id'),'group_id'
 UNION ALL SELECT 'field_def',key,'fields.'||key FROM json_each(json_extract(?1,'$.fields'))
 UNION ALL SELECT 'field_def',key,'fields.'||key FROM json_each(json_extract(?1,'$.form'),'$.fields')
 UNION ALL SELECT 'field_def',value,'role' FROM json_each(json_extract(?1,'$.value'),'$.field_roles')
 UNION ALL SELECT 'users',value,'partner' FROM json_each(json_extract(?1,'$.value'),'$.partner_ids')
 ) SELECT EXISTS(SELECT 1 FROM refs r JOIN desk_archive a ON a.kind=r.kind AND a.id=CAST(r.id AS TEXT)
 LEFT JOIN desktop_head h ON h.kind=a.kind AND h.id=a.id
 WHERE (h.uid IS NULL OR h.uid<>a.uid) AND (?2='' OR ?2=r.field))`, data, field).Scan(&changed)
	if err != nil {
		return err
	}
	if changed {
		return errReference
	}
	return nil
}
