package keydesk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"ant-chrome/backend/internal/keydesk/store"
)

var (
	errMailbox          = errors.New("关联对象已变更，请保留网站分配。双方内容将留在历史中，可在核对后重新操作")
	errStaleLoginResult = errors.New("旧登录结果无法用于已更改的记录，请保留网站记录并重新登录")
)

func (v *vault) conflicts() ([]map[string]any, error) {
	rows, err := v.db.Query(`SELECT c.op,c.body,c.at,l.op IS NOT NULL
 FROM desk_conflict c LEFT JOIN desk_login_results l ON l.op=c.op ORDER BY c.at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var op, body, at string
		var requiresWebsiteVersion bool
		var e store.DesktopConflict
		if err = rows.Scan(&op, &body, &at, &requiresWebsiteVersion); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(body), &e); err != nil {
			return nil, err
		}
		item := map[string]any{"id": op, "entity": e.ID, "kind": e.Kind, "at": at, "action": "conflict", "user": v.user.Username, "device": v.device, "base": e.Base, "local": e.Next, "remote": e.Remote, "fields": e.Fields, "reason": e.Reason}
		if requiresWebsiteVersion {
			item["requiresWebsiteVersion"] = true
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
func (v *vault) resolve(ctx context.Context, p params) error {
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var raw string
	var e store.DesktopConflict
	if err = tx.QueryRow("SELECT body FROM desk_conflict WHERE op=?", p.ID).Scan(&raw); err != nil {
		return err
	}
	if err = json.Unmarshal([]byte(raw), &e); err != nil {
		return err
	}
	if len(p.Choices) != len(e.Fields) {
		return store.ErrInvalid
	}
	for _, k := range e.Fields {
		if p.Choices[k] != "remote" && p.Choices[k] != "local" {
			return store.ErrInvalid
		}
	}
	// A stale plugin result is evidence for an older revision. It cannot
	// be rebased onto another account or override a later manual status.
	var verdict bool
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM desk_login_results WHERE op=?)", p.ID).Scan(&verdict); err != nil {
		return err
	}
	if verdict {
		for _, choice := range p.Choices {
			if choice != "remote" {
				return errStaleLoginResult
			}
		}
		p.Choices = map[string]string{"$": "remote"}
	}
	merged, fields := store.MergeDesktop(e.DesktopEdit, e.Remote, p.Choices)
	if len(fields) > 0 {
		return store.ErrConflict
	}
	var mail bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM desk_pending WHERE op=? AND kind='outlook_mailbox' AND json_extract(next,'$.record_id') IS NOT NULL)", p.ID).Scan(&mail); err != nil {
		return err
	}
	if mail || strings.Contains(e.Reason, "编号") || strings.Contains(e.Reason, "原对象已移除") {
		if !store.DesktopEqual(e.Kind, merged, e.Remote) {
			return errMailbox
		}
	}
	if store.DesktopEqual(e.Kind, merged, e.Remote) {
		record := e.ID
		if e.Kind == "outlook_mailbox" {
			record = fmt.Sprint(e.Next["record_id"])
		}
		// An OL assignment comprises the inventory row and its appended note.
		// Keep unrelated rows in the same bulk operation in their original order.
		affected := `op=? AND (uid=? OR (? AND ((kind='record' AND id=?) OR (kind='outlook_mailbox' AND CAST(json_extract(next,'$.record_id') AS TEXT)=?))))`
		args := []any{p.ID, e.UID, mail, record, record}
		if _, err = tx.Exec("INSERT OR IGNORE INTO desk_dirty SELECT kind,id FROM desk_pending WHERE "+affected, args...); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM desk_pending WHERE "+affected, args...); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM history WHERE id<0 AND id IN (SELECT CAST(id AS INTEGER) FROM desktop_journal WHERE op=? AND kind='history')", p.ID); err != nil {
			return err
		}
		if e.Remote == nil {
			if _, err = tx.Exec("INSERT OR IGNORE INTO desk_remote VALUES(?,?,?,'null')", e.Kind, e.ID, e.UID); err != nil {
				return err
			}
		}
	} else {
		if _, err = tx.Exec("UPDATE desk_pending SET base=?,next=?,allow_dup=? WHERE op=? AND uid=?", encode(e.Remote), encode(merged), strings.Contains(e.Reason, "邮箱已存在"), p.ID, e.UID); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("DELETE FROM desk_conflict WHERE op=?", p.ID); err != nil {
		return err
	}
	if err = v.event(ctx, tx, map[string]any{"type": "resolution", "op": p.ID, "conflict": e, "choices": p.Choices, "result": merged}); err != nil {
		return err
	}
	return tx.Commit()
}
