package keydesk

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

type vault struct {
	loginResultSync bool
	gptLoginSession string
	st              *store.Store
	db              *sql.DB
	user            store.User
	device          string
	keys            *keypouch.DesktopKeys
	cursor          store.DesktopCursor
	api             *api.Server
	notify          func(string, string, int64)
}
type rpc func(context.Context, string, store.DesktopBatch, any) error

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("random source unavailable")
	}
	return hex.EncodeToString(b[:])
}
func encode(x any) string    { b, _ := json.Marshal(x); return string(b) }
func now() string            { return time.Now().UTC().Format(time.RFC3339Nano) }
func number(id string) int64 { n, _ := strconv.ParseInt(id, 10, 64); return n }
func (v *vault) get(key string) string {
	var r string
	_ = v.db.QueryRow("SELECT value FROM desk_kv WHERE key=?", key).Scan(&r)
	return r
}

const setKV = "INSERT INTO desk_kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"

func (v *vault) set(key, value string) error { _, err := v.db.Exec(setKV, key, value); return err }

const initReplica = `
CREATE TABLE IF NOT EXISTS desk_kv(key TEXT PRIMARY KEY,value TEXT);
CREATE TABLE IF NOT EXISTS desk_pending(seq INTEGER PRIMARY KEY AUTOINCREMENT,op TEXT,kind TEXT,id TEXT,uid TEXT,base TEXT,next TEXT,allow_dup INTEGER DEFAULT 0, UNIQUE(op,uid));
CREATE INDEX IF NOT EXISTS pending_entity ON desk_pending(kind,id,seq);
CREATE TABLE IF NOT EXISTS desk_login_results(op TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS desk_remove_login_result AFTER DELETE ON desk_pending
 WHEN OLD.kind='record' BEGIN
 DELETE FROM desk_login_results WHERE op=OLD.op;
END;
CREATE TABLE IF NOT EXISTS desk_remote(kind TEXT,id TEXT,uid TEXT,data TEXT,PRIMARY KEY(kind,id));
CREATE TABLE IF NOT EXISTS desk_archive(token TEXT PRIMARY KEY,seq INTEGER,kind TEXT,id TEXT,uid TEXT,at TEXT,actor INTEGER,device TEXT,op TEXT,data TEXT);
CREATE INDEX IF NOT EXISTS archive_op ON desk_archive(op,uid);
CREATE INDEX IF NOT EXISTS archive_kind ON desk_archive(kind,id,uid);
CREATE INDEX IF NOT EXISTS archive_entity ON desk_archive(uid,seq);
CREATE TABLE IF NOT EXISTS desk_conflict(op TEXT PRIMARY KEY,body TEXT,at TEXT);
CREATE TABLE IF NOT EXISTS desk_dirty(kind TEXT,id TEXT,PRIMARY KEY(kind,id));
CREATE TABLE IF NOT EXISTS desk_log(seq INTEGER PRIMARY KEY, at TEXT, message TEXT);
CREATE TABLE IF NOT EXISTS desk_links(id INTEGER PRIMARY KEY,uid TEXT,profile TEXT);
UPDATE desktop_context SET op='',actor=0,device='',quiet=0,kind='',uid='';
` + initMofaQueue + initMofaInfoQueue
const resetContext = "UPDATE desktop_context SET op='',actor=0,device='',quiet=0,kind='',uid=''"

func openVault(k *keypouch.DesktopKeys, device string, notify func(string, string, int64)) (*vault, error) {
	st, err := store.Open(k.DBPath, k.Key, store.Options{BackupDir: filepath.Join(k.Dir, "backups")})
	if err != nil {
		return nil, err
	}
	// The encrypted VFS also protects the WAL. Keep FULL synchronous on all
	// connections so a successful local save still reaches durable storage.
	var journalMode string
	if err := st.DB().QueryRow("PRAGMA journal_mode=WAL").Scan(&journalMode); err != nil {
		st.Close()
		return nil, err
	}
	v := &vault{st: st, db: st.DB(), keys: k, device: device, notify: notify}
	if err = v.init(); err != nil {
		st.Close()
		return nil, err
	}
	return v, nil
}
func (v *vault) init() error {
	tx, err := v.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(initReplica); err != nil {
		return err
	}
	if _, err = tx.Exec(initLegacyLogin); err != nil {
		return err
	}
	var initialized bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM desk_kv WHERE key='initialized')").Scan(&initialized); err != nil {
		return err
	}
	if !initialized {
		var used bool
		if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM record)").Scan(&used); err != nil || used {
			return errors.New("本地数据库缺少初始化标识")
		}
		if _, err = tx.Exec(`UPDATE desktop_context SET quiet=1;
 DELETE FROM grp; DELETE FROM field_def; DELETE FROM meta WHERE key='business_config';
 DELETE FROM desktop_head; DELETE FROM desktop_journal;
 UPDATE desktop_context SET quiet=0;
 INSERT INTO desk_kv VALUES('initialized','1');`); err != nil {
			return err
		}
	}
	// All local mutations run under Client.mu. The context only labels the SQL
	// triggers. Their queue entries and history commit with each business write.
	for _, a := range []struct{ when, row, base, next string }{
		{"INSERT", "NEW", "'null'", "NEW.data"}, {"UPDATE", "NEW", "OLD.data", "NEW.data"}, {"DELETE", "OLD", "OLD.data", "'null'"},
	} {
		q := fmt.Sprintf(`CREATE TRIGGER IF NOT EXISTS desk_queue_%[1]s AFTER %[1]s ON desktop_head
 WHEN %[2]s.kind NOT IN ('users','history','record_api_test') AND (SELECT length(op) FROM desktop_context)=32 BEGIN
 INSERT INTO desk_pending(op,kind,id,uid,base,next,allow_dup)
 SELECT op,%[2]s.kind,%[2]s.id,%[2]s.uid,%[3]s,%[4]s,coalesce((SELECT value='1' FROM desk_kv WHERE key='allow_dup'),0)
 FROM desktop_context WHERE id=1 ON CONFLICT(op,uid) DO UPDATE SET next=excluded.next;
 END;`, a.when, a.row, a.base, a.next)
		if _, err = tx.Exec(q); err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if data := v.get("cursor"); data != "" {
		if err = json.Unmarshal([]byte(data), &v.cursor); err != nil {
			return err
		}
	}
	return nil
}
func (v *vault) close() { v.st.Close(); v.keys.Clear() }

type sqlExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func (v *vault) beginLocalWrite(allowDuplicate bool) error {
	return v.labelLocalWrite(context.Background(), v.db, newID(), allowDuplicate)
}

func (v *vault) labelLocalWrite(ctx context.Context, db sqlExecutor, op string, allowDuplicate bool) error {
	if _, err := db.ExecContext(ctx, setKV, "allow_dup", allowDuplicate); err != nil {
		return err
	}
	_, err := db.ExecContext(ctx, "UPDATE desktop_context SET op=?,actor=?,device=?,kind='',uid='',quiet=0", op, v.user.ID, v.device)
	return err
}

func transactionalWriteRoute(method, route string) bool {
	switch method {
	case "POST":
		return route == "/api/records"
	case "PUT":
		dir := path.Dir(route)
		return dir == "/api/records" || dir == "/api/drafts"
	case "DELETE":
		dir := path.Dir(route)
		return dir == "/api/drafts" || dir == "/api/groups"
	default:
		return false
	}
}

type localReply struct {
	Reply
	queued bool
}

func (v *vault) local(method, path, body string) localReply {
	requestPath, _, _ := strings.Cut(path, "?")
	write := method != "GET" && (method != "POST" || requestPath != "/api/records/check-email")
	groupDelete := method == "DELETE" && strings.HasPrefix(requestPath, "/api/groups/")
	ctx := context.Background()
	var op string
	if write {
		var opt struct {
			Allow bool `json:"allow_duplicate_email"`
		}
		_ = json.Unmarshal([]byte(body), &opt)
		op = newID()
		if transactionalWriteRoute(method, requestPath) {
			// Label the outbox inside the same durable transaction as the edit.
			ctx = store.WithDesktopWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
				return v.labelLocalWrite(ctx, tx, op, opt.Allow)
			}, func(ctx context.Context, tx *sql.Tx) error {
				if groupDelete {
					if err := v.checkGroupDeleteBatch(ctx, tx, op); err != nil {
						return err
					}
				}
				_, err := tx.ExecContext(ctx, resetContext)
				return err
			})
		} else {
			if err := v.labelLocalWrite(ctx, v.db, op, opt.Allow); err != nil {
				return localReply{Reply: saveError}
			}
			defer v.db.Exec(resetContext)
		}
	}
	status, data := v.api.RequestContext(ctx, method, path, body)
	result := localReply{Reply: Reply{status, data}}
	if write {
		// Read the committed journal, since a local POST can be read-only or a no-op.
		// If this check fails, periodic sync still finds any durable writes.
		_ = v.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM desk_pending
			WHERE op=?)`, op).Scan(&result.queued)
	}
	return result
}
func (v *vault) writeRemote(ctx context.Context, tx *sql.Tx, kind, id, uid, data string) error {
	row, err := store.DecodeRow([]byte(data))
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET quiet=0,kind=?,uid=?", kind, uid); err != nil {
		return err
	}
	return store.WriteDesktopRow(ctx, tx, kind, id, row)
}

func remoteGroupDeleteBlocked(ctx context.Context, tx *sql.Tx, kind, id, data string) (bool, error) {
	if kind != "grp" || data != "null" {
		return false, nil
	}
	// Keep the group while a record move is deferred by a local edit. The
	// canonical deletion stays in desk_remote until those moves are applied.
	var blocked bool
	err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM record WHERE group_id=?)", id).Scan(&blocked)
	return blocked, err
}

func (v *vault) applyPage(ctx context.Context, p store.DesktopPage) error {
	prev := v.cursor
	if p.Cursor.Database == "" || p.Cursor.Generation == "" || prev.Database != "" && (p.Cursor.Database != prev.Database || p.Cursor.Generation != prev.Generation) || p.Cursor.Seq < prev.Seq {
		return store.ErrDesktopReset
	}
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	all := false
	ids := map[int64]bool{}
	kinds := map[string]bool{}
	apply := func(kind, id, uid, data string) error {
		actual, _, err := store.DesktopHead(ctx, tx, kind, id)
		if err != nil {
			return err
		}
		if actual != "" && actual != uid {
			return store.ErrDesktopReset
		}
		if kind == "grp" && actual == "" && data != "null" {
			// A just-acknowledged offline deletion can make an earlier website
			// revision recreate the group temporarily for its record changes.
			// Continue its local journal instead of starting again at revision 1.
			if _, err := tx.ExecContext(ctx, `INSERT INTO desktop_head(kind,id,uid,owner,revision,data)
				SELECT 'grp',?,?,0,max(revision)+1,? FROM desktop_journal
				WHERE kind='grp' AND id=? AND uid=? HAVING max(revision) IS NOT NULL`,
				id, uid, data, id, uid); err != nil {
				return err
			}
		}
		if err = v.writeRemote(ctx, tx, kind, id, uid, data); err != nil {
			return err
		}
		switch kind {
		case "grp", "field_def", "meta":
			all = true
		case "record":
			if err = v.applyMofaProjection(ctx, tx, id); err != nil {
				return err
			}
			if err = v.applyMofaInfoProjection(ctx, tx, id); err != nil {
				return err
			}
			if data == "null" {
				all = true
				if _, err = tx.ExecContext(ctx, "INSERT INTO record_fts(record_fts) VALUES('delete-all'); DELETE FROM record_search;"); err != nil {
					return err
				}
			} else {
				ids[number(id)] = true
			}
		}
		kinds[kind] = true
		return nil
	}
	for _, e := range p.Changes {
		if e.Seq <= prev.Seq || e.Seq > p.Cursor.Seq || e.Token == "" || len(e.UID) != 32 || e.Owner != 0 && e.Owner != v.user.ID {
			return store.ErrDesktopReset
		}
		prev.Seq, prev.Token = e.Seq, e.Token
		data := string(e.Data)
		if e.Deleted {
			data = "null"
		}
		if _, err = tx.ExecContext(ctx, "INSERT INTO desk_archive VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(token) DO NOTHING", e.Token, e.Seq, e.Kind, e.ID, e.UID, e.At, e.Actor, e.Device, e.Op, data); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "INSERT OR REPLACE INTO desk_remote VALUES(?,?,?,?)", e.Kind, e.ID, e.UID, data); err != nil {
			return err
		}
		var pending bool
		if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desk_pending WHERE kind=? AND
 (id=? OR (kind='outlook_mailbox' AND (json_extract(next,'$.record_id')=json_extract(?,'$.record_id') OR json_extract(next,'$.email')=json_extract(?,'$.email') COLLATE NOCASE))))`, e.Kind, e.ID, data, data).Scan(&pending); err != nil {
			return err
		}
		blocked, err := remoteGroupDeleteBlocked(ctx, tx, e.Kind, e.ID, data)
		if err != nil {
			return err
		}
		if pending || blocked {
			// The canonical assignment may name a record already assigned to a
			// different mailbox locally. Quarantine the stock immediately. Its
			// full identity and note remain in the archive until resolution.
			if e.Kind == "outlook_mailbox" {
				if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET quiet=1"); err != nil {
					return err
				}
				if _, err = tx.ExecContext(ctx, "UPDATE outlook_mailbox SET used_at=json_extract(?,'$.used_at') WHERE id=? AND used_at IS NULL AND json_extract(?,'$.used_at') IS NOT NULL", data, e.ID, data); err != nil {
					return err
				}
				if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET quiet=0"); err != nil {
					return err
				}
				kinds[e.Kind] = true
			}
			if _, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO desk_dirty VALUES(?,?)", e.Kind, e.ID); err != nil {
				return err
			}
			continue
		}
		if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET op=?,actor=?,device=?", "r:"+e.Token, e.Actor, e.Device); err != nil {
			return err
		}
		if err = apply(e.Kind, e.ID, e.UID, data); err != nil {
			return fmt.Errorf("apply %s #%s: %w", e.Kind, e.ID, err)
		}
		if e.Kind == "desktop_event" {
			if err = v.handleEvent(tx, data); err != nil {
				return err
			}
		}
	}
	if prev.Seq != p.Cursor.Seq || prev.Token != p.Cursor.Token {
		return store.ErrDesktopReset
	}
	rows, err := tx.QueryContext(ctx, `SELECT r.kind,r.id,r.uid,r.data FROM desk_dirty d JOIN desk_remote r USING(kind,id)
 WHERE NOT EXISTS(SELECT 1 FROM desk_pending p WHERE p.kind=d.kind AND (p.id=d.id OR
 (p.kind='outlook_mailbox' AND (json_extract(p.next,'$.record_id')=json_extract(r.data,'$.record_id') OR json_extract(p.next,'$.email')=json_extract(r.data,'$.email') COLLATE NOCASE))))
 ORDER BY (r.kind='grp' AND r.data='null'), d.rowid`)
	if err != nil {
		return err
	}
	var dirty [][4]string
	for rows.Next() {
		var r [4]string
		if err = rows.Scan(&r[0], &r[1], &r[2], &r[3]); err != nil {
			rows.Close()
			return err
		}
		dirty = append(dirty, r)
	}
	if err = rows.Close(); err != nil {
		return err
	}
	// Release provisional associations together before importing canonical assignments.
	for _, r := range dirty {
		if r[0] == "outlook_mailbox" {
			if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET quiet=1"); err != nil {
				return err
			}
			if _, err = tx.ExecContext(ctx, "UPDATE outlook_mailbox SET record_id=NULL WHERE id=?", r[1]); err != nil {
				return err
			}
		}
	}
	for _, r := range dirty {
		blocked, err := remoteGroupDeleteBlocked(ctx, tx, r[0], r[1], r[3])
		if err != nil {
			return err
		}
		if blocked {
			continue
		}
		if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET op='reconcile',actor=0,device=''"); err != nil {
			return err
		}
		if err = apply(r[0], r[1], r[2], r[3]); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "DELETE FROM desk_dirty WHERE kind=? AND id=?", r[0], r[1]); err != nil {
			return err
		}
	}
	if err = v.finishDraftPurges(tx); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, resetContext); err != nil {
		return err
	}
	publish, err := v.st.RefreshDesktop(ctx, tx, all, ids)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, setKV, "cursor", encode(p.Cursor)); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	v.cursor = p.Cursor
	publish()
	for k := range kinds {
		v.notify(eventKind(k), "sync", 0)
	}
	return nil
}
func eventKind(k string) string {
	switch k {
	case "grp":
		return "group"
	case "field_def":
		return "field"
	case "meta":
		return "business"
	case "record_draft":
		return "draft"
	}
	return k
}
