package keydesk

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"strconv"

	"ant-chrome/backend/internal/keydesk/store"
)

// Both snapshots live inside the encrypted vault. They are separate from the
// working replica and cursor until the user confirms this exact preview.
const recoverySchema = `
CREATE INDEX IF NOT EXISTS pending_uid ON desk_pending(uid);
CREATE TABLE IF NOT EXISTS desk_recovery_site(
 token TEXT PRIMARY KEY, seq INTEGER UNIQUE, kind TEXT, id TEXT, uid TEXT,
 at TEXT, actor INTEGER, device TEXT, op TEXT, data TEXT, owner INTEGER, revision INTEGER
);
CREATE INDEX IF NOT EXISTS desk_recovery_entity ON desk_recovery_site(kind,id,seq);
CREATE TABLE IF NOT EXISTS desk_recovery_local(
 kind TEXT, id TEXT, uid TEXT, data TEXT, PRIMARY KEY(kind,id)
);
DELETE FROM desk_recovery_site;
DELETE FROM desk_recovery_local;
INSERT INTO desk_recovery_local SELECT kind,id,uid,data FROM desktop_head;
`

var errRecoveryChanged = errors.New("恢复预览已失效，请重新核对两端数据")
var errRecoveryOwner = errors.New("无法核实原账号身份，已暂停恢复并保留本地数据")

func (v *vault) prepareRecovery(ctx context.Context, call rpc) error {
	if v.get("recovery") != "needed" {
		return errRecoveryChanged
	}
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, recoverySchema); err != nil {
		return err
	}
	put, err := tx.PrepareContext(ctx, `INSERT INTO desk_recovery_site VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer put.Close()
	var cur store.DesktopCursor
	for {
		var p store.DesktopPage
		if err = call(ctx, "pull", store.DesktopBatch{Cursor: cur}, &p); err != nil {
			return err
		}
		if p.Cursor.Database == "" || p.Cursor.Generation == "" ||
			cur.Database != "" && (cur.Database != p.Cursor.Database || cur.Generation != p.Cursor.Generation) ||
			p.More && len(p.Changes) == 0 {
			return errRecoveryChanged
		}
		cur.Database, cur.Generation = p.Cursor.Database, p.Cursor.Generation
		for _, c := range p.Changes {
			if c.Seq <= cur.Seq || len(c.Token) != 32 || len(c.UID) != 32 || c.ID == "" || c.Revision <= 0 {
				return errRecoveryChanged
			}
			r, e := store.DecodeRow(c.Data)
			if e != nil || (r == nil) != c.Deleted || r != nil && store.DesktopKey(r, c.Kind) != c.ID {
				return errRecoveryChanged
			}
			if c.Owner != 0 && c.Owner != v.user.ID ||
				(c.Kind == "record_draft" || c.Kind == "desktop_event") && (c.Owner != v.user.ID || r != nil && r["user_id"] != float64(v.user.ID)) {
				return errRecoveryOwner
			}
			if _, err = put.ExecContext(ctx, c.Token, c.Seq, c.Kind, c.ID, c.UID, c.At, c.Actor, c.Device, c.Op, string(c.Data), c.Owner, c.Revision); err != nil {
				return err
			}
			cur.Seq, cur.Token = c.Seq, c.Token
		}
		if cur != p.Cursor {
			return errRecoveryChanged
		}
		if !p.More {
			break
		}
	}
	// A restored database may have given this numeric login ID to someone
	// else. Never show that user's private data or send them the old queue.
	var same bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS (
 SELECT 1 FROM desk_recovery_local l JOIN desk_recovery_site r USING (kind,id,uid)
 WHERE l.kind='users' AND l.id=? AND r.data<>'null' AND r.seq=(
  SELECT max(seq) FROM desk_recovery_site WHERE kind=l.kind AND id=l.id))`, strconv.FormatInt(v.user.ID, 10)).Scan(&same); err != nil {
		return err
	}
	if !same {
		return errRecoveryOwner
	}
	raw, err := json.Marshal(cur)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO desk_kv(key,value) VALUES('recovery_cursor',?),('recovery',?)`, string(raw), newID()); err != nil {
		return err
	}
	return tx.Commit()
}

type recoveryItem struct {
	ID             string           `json:"id"`
	Kind           string           `json:"kind"`
	Entity         string           `json:"entity"`
	Label          string           `json:"label,omitempty"`
	At             string           `json:"at"`
	Action         string           `json:"action"`
	Local          store.DesktopRow `json:"local"`
	Remote         store.DesktopRow `json:"remote"`
	uid, remoteUID string
}
type recoveryList struct {
	Token string         `json:"token"`
	Items []recoveryItem `json:"items"`
}

func (v *vault) recoveryPreview() (any, error) {
	return v.recoveryList(context.Background())
}

// A same-number row with another UID is always a separate object, even if
// every business field happens to match. Remote-only objects are read-only.
const recoveryRows = `WITH head AS (
 SELECT s.* FROM desk_recovery_site s
 JOIN (SELECT kind,id,max(seq) AS seq FROM desk_recovery_site GROUP BY kind,id) USING(kind,id,seq)
)
SELECT kind,id,coalesce(l.uid,''),coalesce(r.uid,''),coalesce(l.data,'null'),coalesce(r.data,'null'),
 coalesce(json_extract(l.data,'$.updated_at'),json_extract(l.data,'$.used_at'),json_extract(l.data,'$.at'),r.at,'')
 FROM desk_recovery_local l FULL JOIN head r USING(kind,id)
 WHERE kind NOT IN ('users','history','record_api_test')
 ORDER BY CASE kind WHEN 'grp' THEN 1 WHEN 'field_def' THEN 2 WHEN 'meta' THEN 3 WHEN 'record' THEN 4 ELSE 5 END,id`

func (v *vault) recoveryList(ctx context.Context) (recoveryList, error) {
	out := recoveryList{Token: v.get("recovery"), Items: []recoveryItem{}}
	if out.Token == "" || out.Token == "needed" {
		return recoveryList{}, errRecoveryChanged
	}
	rows, err := v.db.QueryContext(ctx, recoveryRows)
	if err != nil {
		return recoveryList{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var item recoveryItem
		var local, remote string
		if err = rows.Scan(&item.Kind, &item.Entity, &item.uid, &item.remoteUID, &local, &remote, &item.At); err != nil {
			return recoveryList{}, err
		}
		if item.Local, err = store.DecodeRow([]byte(local)); err != nil {
			return recoveryList{}, err
		}
		if item.Remote, err = store.DecodeRow([]byte(remote)); err != nil {
			return recoveryList{}, err
		}
		if item.Kind == "desktop_event" && item.Local != nil {
			var e struct{ Type string }
			body, _ := item.Local["body"].(string)
			if err = json.Unmarshal([]byte(body), &e); err != nil {
				return recoveryList{}, err
			}
			if e.Type == "purge" {
				continue
			} // Only the online purge endpoint may redact drafts.
		}
		if item.Local == nil && item.Remote == nil || item.uid == item.remoteUID && store.DesktopEqual(item.Kind, item.Local, item.Remote) {
			continue
		}
		item.Action = "restore"
		item.ID = "local:" + item.uid
		if item.Local == nil {
			item.ID = "site:" + item.remoteUID
		}
		if item.uid != "" && item.remoteUID != "" && item.uid != item.remoteUID {
			item.Label = "#" + item.Entity + " · 编号已复用，需处理冲突"
		}
		out.Items = append(out.Items, item)
	}
	if err = rows.Err(); err != nil {
		return recoveryList{}, err
	}
	if err = rows.Close(); err != nil {
		return recoveryList{}, err
	}
	// Recover journal entries separately. A newer business row cannot
	// substitute for the intervening versions that the site has lost.
	rows, err = v.db.QueryContext(ctx, `WITH events AS MATERIALIZED (
 SELECT json_extract(data,'$.body') AS body FROM desk_recovery_site WHERE kind='desktop_event'
 UNION ALL SELECT json_extract(next,'$.body') FROM desk_pending WHERE kind='desktop_event'
 UNION ALL SELECT json_extract(data,'$.body') FROM desk_recovery_local WHERE kind='desktop_event'
 )
 SELECT a.token,a.kind,a.id,a.uid,a.at,a.data FROM desk_archive a
 WHERE a.kind NOT IN ('users','record_api_test','desktop_event') AND a.data<>'null'
 AND NOT EXISTS(SELECT 1 FROM desk_recovery_site s WHERE s.token=a.token)
 AND a.token NOT IN (SELECT coalesce(json_extract(body,'$.change.token'),'') FROM events WHERE json_extract(body,'$.type')='recovered')
 AND a.uid NOT IN (SELECT coalesce(json_extract(body,'$.uid'),'') FROM events WHERE json_extract(body,'$.type')='purge')
 ORDER BY a.seq,a.token`)
	if err != nil {
		return recoveryList{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var item recoveryItem
		var token, data string
		if err = rows.Scan(&token, &item.Kind, &item.Entity, &item.uid, &item.At, &data); err != nil {
			return recoveryList{}, err
		}
		if item.Local, err = store.DecodeRow([]byte(data)); err != nil {
			return recoveryList{}, err
		}
		item.ID = "history:" + token
		item.Action = "history"
		item.Label = "历史 · #" + item.Entity
		out.Items = append(out.Items, item)
	}
	return out, rows.Err()
}

func (v *vault) recover(ctx context.Context, call rpc, token string, ids []string) error {
	if token == "" || token == "needed" || v.get("recovery") != token {
		return errRecoveryChanged
	}
	var cur store.DesktopCursor
	if json.Unmarshal([]byte(v.get("recovery_cursor")), &cur) != nil || cur.Database == "" {
		return errRecoveryChanged
	}
	preview, err := v.recoveryList(ctx)
	if err != nil {
		return err
	}
	selected := make(map[string]bool, len(ids))
	for _, id := range ids {
		selected[id] = true
	}
	actions := make([]recoveryItem, 0, len(ids))
	for _, item := range preview.Items {
		if selected[item.ID] && item.Local != nil {
			actions = append(actions, item)
			delete(selected, item.ID)
		}
	}
	if len(selected) != 0 || len(actions) != len(ids) {
		return errRecoveryChanged
	}
	// The server compares the exact database, generation, token and visible
	// tip immediately before creating its encrypted backup. Changed data
	// requires a fresh preview and explicit selection.
	var saved struct {
		Saved bool `json:"saved"`
	}
	if err = call(ctx, "checkpoint", store.DesktopBatch{Cursor: cur}, &saved); err != nil {
		if errors.Is(err, store.ErrDesktopReset) {
			if e := v.set("recovery", "needed"); e != nil {
				return e
			}
		}
		return err
	}
	if !saved.Saved {
		return errors.New("未确认网站备份，恢复未执行")
	}
	path := filepath.Join(filepath.Dir(v.st.Path()), "backups", "desktop-recovery-"+newID()+".db")
	if _, err = v.st.BackupTo(ctx, path); err != nil {
		return err
	}

	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var changed bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(
 SELECT * FROM desk_recovery_local EXCEPT SELECT kind,id,uid,data FROM desktop_head)
 OR EXISTS(SELECT kind,id,uid,data FROM desktop_head EXCEPT SELECT * FROM desk_recovery_local)`).Scan(&changed); err != nil {
		return err
	}
	if changed {
		return errRecoveryChanged
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM desk_remote;
 INSERT INTO desk_remote SELECT kind,id,uid,data FROM desk_recovery_site
 JOIN (SELECT kind,id,max(seq) AS seq FROM desk_recovery_site GROUP BY kind,id) USING(kind,id,seq);`); err != nil {
		return err
	}
	if err = v.queueRecovery(ctx, tx, actions); err != nil {
		return err
	}
	if err = v.acceptRecovery(ctx, tx); err != nil {
		return err
	}
	publish, err := v.st.RefreshDesktop(ctx, tx, true, nil)
	if err != nil {
		return err
	}
	// Verify the new baseline before moving the durable cursor. The only
	// permitted differences are protected by a durable outgoing operation.
	var missing bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(
 SELECT 1 FROM desk_remote r FULL JOIN desktop_head h USING(kind,id)
 WHERE (coalesce(r.data,'null')<>coalesce(h.data,'null') OR (h.uid IS NOT NULL AND r.uid<>h.uid))
 AND NOT (h.kind IS 'history' AND CAST(h.id AS INTEGER)<0)
 AND NOT EXISTS(SELECT 1 FROM desk_pending p WHERE p.kind=coalesce(h.kind,r.kind) AND p.id=coalesce(h.id,r.id)))
 OR EXISTS(SELECT 1 FROM pragma_foreign_key_check)`).Scan(&missing); err != nil {
		return err
	}
	if missing {
		return errRecoveryChanged
	}
	if _, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO desk_kv(key,value) VALUES('cursor',?),
 ('recovery',''),('recovery_cursor','')`, encode(cur)); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM desk_recovery_local; DELETE FROM desk_recovery_site;`); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	v.cursor = cur
	publish()
	for _, kind := range []string{"record", "group", "field", "business", "draft", "outlook_mailbox"} {
		v.notify(kind, "sync", 0)
	}
	return nil
}

func (v *vault) queueRecovery(ctx context.Context, tx *sql.Tx, actions []recoveryItem) error {
	// Preserve operation boundaries for a mailbox assignment and its note.
	byRecord := map[string]string{}
	for _, item := range actions {
		if item.Action == "history" {
			if err := v.queueRecoveredHistory(ctx, tx, item); err != nil {
				return err
			}
			continue
		}
		var pending bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desk_pending WHERE kind=? AND id=?)`, item.Kind, item.Entity).Scan(&pending); err != nil {
			return err
		}
		if pending {
			continue
		}
		op := newID()
		switch item.Kind {
		case "record":
			byRecord[item.Entity] = op
		case "outlook_mailbox":
			if id, ok := item.Local["record_id"].(float64); ok {
				if recordOp := byRecord[strconv.FormatInt(int64(id), 10)]; recordOp != "" {
					op = recordOp
				}
			}
		}
		base := item.Remote
		if item.uid != item.remoteUID {
			base = nil
		}
		before, err := json.Marshal(base)
		if err != nil {
			return err
		}
		next, err := json.Marshal(item.Local)
		if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO desk_pending(op,kind,id,uid,base,next) VALUES(?,?,?,?,?,?)`, op, item.Kind, item.Entity, item.uid, string(before), string(next)); err != nil {
			return err
		}
	}
	return v.protectRecoveryQueue(ctx, tx)
}

func (v *vault) queueRecoveredHistory(ctx context.Context, tx *sql.Tx, item recoveryItem) error {
	var c store.DesktopChange
	c.Token = item.ID[len("history:"):]
	var data string
	if err := tx.QueryRowContext(ctx, `SELECT seq,kind,id,uid,at,actor,device,op,data FROM desk_archive WHERE token=?`, c.Token).Scan(&c.Seq, &c.Kind, &c.ID, &c.UID, &c.At, &c.Actor, &c.Device, &c.Op, &data); err != nil {
		return err
	}
	c.Data = json.RawMessage(data)
	if c.Kind == "record_draft" {
		c.Owner = v.user.ID
		if item.Local["user_id"] != float64(c.Owner) {
			return errRecoveryOwner
		}
	}
	return v.event(ctx, tx, map[string]any{"type": "recovered", "change": c})
}

// Existing operations are immutable: a lost receipt may make their replay
// necessary. Never silently rebase them onto the restored site's old state.
func (v *vault) protectRecoveryQueue(ctx context.Context, tx *sql.Tx) error {
	// A different record can occupy the old numeric ID. Check references
	// as well as the object being pushed, including IDs inside JSON fields.
	// Match SQLite's exact group names and NOCASE mailbox addresses.
	// A match on a unique value is evidence of a conflict, never identity.
	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE
 site_keys(k,val,uid,id) AS MATERIALIZED (
 SELECT 'group',json_extract(data,'$.name'),uid,id FROM desk_remote WHERE kind='grp'
 UNION ALL SELECT 'email',lower(json_extract(data,'$.email')),uid,id FROM desk_remote WHERE kind='outlook_mailbox'
 UNION ALL SELECT 'recipient',json_extract(data,'$.record_id'),uid,id FROM desk_remote WHERE kind='outlook_mailbox'
 ), proposed(k,val,uid) AS (
 SELECT 'group',json_extract(next,'$.name'),uid FROM desk_pending WHERE kind='grp'
 UNION ALL SELECT 'email',lower(json_extract(next,'$.email')),uid FROM desk_pending WHERE kind='outlook_mailbox'
 UNION ALL SELECT 'recipient',json_extract(next,'$.record_id'),uid FROM desk_pending WHERE kind='outlook_mailbox'
 ), clashes(uid,other) AS (
 SELECT p.uid,min(s.id) FROM proposed p JOIN site_keys s USING(k,val)
 WHERE s.uid<>p.uid GROUP BY p.uid
 ), refs(uid,kind,id) AS (
 SELECT uid,'grp',json_extract(next,'$.group_id') FROM desk_pending WHERE kind='record'
 UNION ALL SELECT uid,'record',json_extract(next,'$.record_id') FROM desk_pending WHERE kind IN ('record_draft','outlook_mailbox')
 UNION ALL SELECT uid,'grp',json_extract(json_extract(next,'$.form'),'$.group_id') FROM desk_pending WHERE kind='record_draft'
 UNION ALL SELECT p.uid,'field_def',f.key FROM desk_pending p,json_each(json_extract(next,'$.fields')) f WHERE p.kind='record'
 UNION ALL SELECT p.uid,'field_def',f.key FROM desk_pending p,json_each(json_extract(next,'$.form'),'$.fields') f WHERE p.kind='record_draft'
 UNION ALL SELECT p.uid,'field_def',f.value FROM desk_pending p,json_each(json_extract(next,'$.value'),'$.field_roles') f WHERE p.kind='meta'
 UNION ALL SELECT p.uid,'users',f.value FROM desk_pending p,json_each(json_extract(next,'$.value'),'$.partner_ids') f WHERE p.kind='meta'
 ), unsafe AS (
 SELECT DISTINCT ref.uid FROM refs ref JOIN desk_recovery_local l ON l.kind=ref.kind AND l.id=CAST(ref.id AS TEXT)
 LEFT JOIN desk_remote r ON r.kind=l.kind AND r.id=l.id
 WHERE l.uid<>r.uid OR r.data='null' OR r.uid IS NULL AND NOT EXISTS(
   SELECT 1 FROM desk_pending a WHERE a.uid=l.uid AND NOT EXISTS(SELECT 1 FROM desk_conflict c WHERE c.op=a.op)
   AND NOT EXISTS(SELECT 1 FROM clashes x WHERE x.uid=a.uid))
 UNION
 SELECT ref.uid FROM refs ref JOIN desk_recovery_local l ON l.kind=ref.kind AND l.id=CAST(ref.id AS TEXT)
 JOIN unsafe u ON u.uid=l.uid WHERE NOT EXISTS(SELECT 1 FROM desk_remote r WHERE r.uid=l.uid AND r.data<>'null')
 )
 SELECT p.op,p.kind,p.id,p.uid,p.base,p.next,coalesce(s.uid,''),coalesce(s.data,'null'),p.uid IN unsafe,
 EXISTS(SELECT 1 FROM desk_pending earlier WHERE earlier.uid=p.uid AND earlier.seq<p.seq),
 coalesce(x.other,''),coalesce(other.data,'null')
 FROM desk_pending p LEFT JOIN desk_remote s USING(kind,id)
 LEFT JOIN clashes x ON x.uid=p.uid LEFT JOIN desk_remote other ON other.kind=p.kind AND other.id=x.other
 WHERE NOT EXISTS(SELECT 1 FROM desk_conflict c WHERE c.op=p.op)
 ORDER BY p.seq`)
	if err != nil {
		return err
	}
	defer rows.Close()
	conflicts := map[string]store.DesktopConflict{}
	for rows.Next() {
		var op, base, next, uid, site, otherID, other string
		var c store.DesktopConflict
		var unsafe, chained bool
		if err = rows.Scan(&op, &c.Kind, &c.ID, &c.UID, &base, &next, &uid, &site, &unsafe, &chained, &otherID, &other); err != nil {
			return err
		}
		if c.Base, err = store.DecodeRow([]byte(base)); err != nil {
			return err
		}
		if c.Next, err = store.DecodeRow([]byte(next)); err != nil {
			return err
		}
		if c.Remote, err = store.DecodeRow([]byte(site)); err != nil {
			return err
		}
		switch {
		case uid != "" && uid != c.UID:
			c.Reason = "编号已用于另一个对象，请保留双方副本"
		case otherID != "":
			c.Reason = "邮箱地址或领用记录已关联网站的另一邮箱，编号 #" + otherID
			if c.Kind == "grp" {
				c.Reason = "同名分组已存在，网站编号 #" + otherID
			}
			if c.Remote, err = store.DecodeRow([]byte(other)); err != nil {
				return err
			}
		case c.Kind == "outlook_mailbox" && c.Remote["record_id"] != nil && c.Remote["record_id"] != c.Next["record_id"]:
			c.Reason = "该邮箱在网站已领用，关联记录编号不同"
		case unsafe:
			c.Reason = "关联编号已复用或关联对象未补回"
		case !chained && !store.DesktopEqual(c.Kind, c.Base, c.Remote) && !store.DesktopEqual(c.Kind, c.Next, c.Remote):
			c.Reason = "网站回退后原待上传操作的基础版本发生变化"
		default:
			continue
		}
		c.Fields = []string{"$"}
		if _, exists := conflicts[op]; !exists || uid != "" && uid != c.UID || otherID != "" {
			conflicts[op] = c
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	for op, c := range conflicts {
		if err = v.saveConflict(ctx, tx, op, c); err != nil {
			return err
		}
	}
	return nil
}

// This operation runs once, on explicit confirmation. The active replica
// follows the confirmed server heads plus safe pending edits. A reused ID
// remains the server's row. The local copy is retained separately by its
// original UID in the queue, conflict, archive and independent backup.
func (v *vault) acceptRecovery(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `
 PRAGMA defer_foreign_keys=ON;
 UPDATE desktop_context SET quiet=1, op='recover:', actor=0, device='', uid='', kind='';
 DELETE FROM desk_dirty;
 -- A duplicate may be a different site's row under another ID. Record
 -- absence at the proposed ID so choosing the site can reconcile it.
 INSERT OR IGNORE INTO desk_remote SELECT p.kind,p.id,p.uid,'null'
 FROM desk_pending p JOIN desk_conflict c USING(op) WHERE p.kind IN ('grp','outlook_mailbox');
 INSERT INTO desk_dirty SELECT DISTINCT p.kind,p.id FROM desk_pending p JOIN desk_remote r USING(kind,id);
 CREATE TEMP TABLE recovery_target(kind TEXT,id TEXT,uid TEXT UNIQUE,data TEXT,PRIMARY KEY(kind,id));
 INSERT INTO recovery_target SELECT * FROM desk_remote WHERE data<>'null';
 CREATE TEMP TABLE recovery_safe(uid TEXT PRIMARY KEY);
 INSERT INTO recovery_safe SELECT DISTINCT p.uid FROM desk_pending p
 WHERE NOT EXISTS(SELECT 1 FROM desk_pending q JOIN desk_conflict c USING(op) WHERE q.uid=p.uid);
 DELETE FROM recovery_target WHERE uid IN recovery_safe;
 INSERT INTO recovery_target
 SELECT l.kind,l.id,l.uid,l.data FROM desktop_head l
 WHERE l.uid IN recovery_safe
 AND NOT EXISTS(SELECT 1 FROM desk_remote r WHERE r.kind=l.kind AND r.id=l.id AND r.uid<>l.uid);
 DROP TABLE recovery_safe;
 -- Do not allocate a disputed mailbox again. Keep its exact server
 -- version in desk_remote. The normal dirty replay releases it on resolution.
 CREATE TEMP TABLE recovery_hold AS
 SELECT r.id,max(json_extract(p.next,'$.used_at')) AS assigned FROM desk_remote r
 JOIN desk_pending p USING(kind) JOIN desk_conflict c ON c.op=p.op
 WHERE r.kind='outlook_mailbox' AND r.data<>'null' AND json_extract(r.data,'$.used_at') IS NULL
 AND json_extract(p.next,'$.record_id') IS NOT NULL
 AND (r.id=p.id OR json_extract(r.data,'$.email')=json_extract(p.next,'$.email') COLLATE NOCASE) GROUP BY r.id;
 INSERT OR IGNORE INTO desk_dirty SELECT 'outlook_mailbox',id FROM recovery_hold;
 INSERT INTO recovery_target
 SELECT h.kind,h.id,h.uid,h.data FROM desktop_head h
 WHERE h.kind='history' AND CAST(h.id AS INTEGER)<0
 AND EXISTS(SELECT 1 FROM desktop_journal j JOIN desk_pending p USING(op) WHERE j.uid=h.uid)
 AND EXISTS(SELECT 1 FROM recovery_target t JOIN desktop_head r USING(kind,id,uid)
  WHERE r.kind='record' AND r.id=CAST(json_extract(h.data,'$.record_id') AS TEXT));
 DELETE FROM record_api_test;
 DELETE FROM outlook_mailbox;
 DELETE FROM record_draft;
 DELETE FROM desktop_event;
 DELETE FROM history;
 DELETE FROM record WHERE NOT EXISTS(SELECT 1 FROM recovery_target t JOIN desktop_head h USING(kind,id,uid)
     WHERE t.kind='record' AND t.id=CAST(record.id AS TEXT));
 DELETE FROM grp;
 DELETE FROM field_def;
 DELETE FROM meta WHERE key='business_config';
 DELETE FROM users WHERE NOT EXISTS(SELECT 1 FROM recovery_target t WHERE t.kind='users' AND t.id=CAST(users.id AS TEXT));
 DELETE FROM desktop_head;
 INSERT INTO record_fts(record_fts) VALUES('delete-all');
 DELETE FROM record_search;`)
	if err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT kind,id,uid,data FROM recovery_target ORDER BY
 CASE kind WHEN 'users' THEN 1 WHEN 'grp' THEN 2 WHEN 'field_def' THEN 3
 WHEN 'meta' THEN 4 WHEN 'record' THEN 5 WHEN 'record_api_test' THEN 7 ELSE 6 END`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var kind, id, uid, data string
		if err = rows.Scan(&kind, &id, &uid, &data); err != nil {
			return err
		}
		r, e := store.DecodeRow([]byte(data))
		if e != nil {
			return e
		}
		if err = store.WriteDesktopRow(ctx, tx, kind, id, r); err != nil {
			return err
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	// Leave a revision gap, which forces the next local edit to checkpoint
	// a full row instead of applying a patch to the abandoned branch.
	if _, err = tx.ExecContext(ctx, `
 UPDATE outlook_mailbox SET used_at=(SELECT assigned FROM recovery_hold WHERE recovery_hold.id=CAST(outlook_mailbox.id AS TEXT))
 WHERE used_at IS NULL AND CAST(id AS TEXT) IN (SELECT id FROM recovery_hold);
 DROP TABLE recovery_hold;
 INSERT INTO desktop_head(kind,id,uid,owner,revision,data)
 SELECT t.kind,t.id,t.uid,
 CASE WHEN t.kind IN ('desktop_event','record_draft') THEN json_extract(t.data,'$.user_id') ELSE 0 END,
 coalesce((SELECT max(j.revision) FROM desktop_journal j WHERE j.uid=t.uid),0)+1,t.data FROM recovery_target t;
 DROP TABLE recovery_target;
 UPDATE desktop_context SET quiet=0, op='', actor=0, device='', uid='', kind='';`); err != nil {
		return err
	}
	rows, err = tx.QueryContext(ctx, `SELECT s.data FROM desk_recovery_site s WHERE s.kind='desktop_event' AND s.data<>'null'
 AND NOT EXISTS(SELECT 1 FROM desk_archive a WHERE a.token=s.token) ORDER BY s.seq`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var data string
		if err = rows.Scan(&data); err != nil {
			return err
		}
		if err = v.handleEvent(tx, data); err != nil {
			return err
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT OR IGNORE INTO desk_archive(token,seq,kind,id,uid,at,actor,device,op,data)
 SELECT token,seq,kind,id,uid,at,actor,device,op,data FROM desk_recovery_site`)
	return err
}
