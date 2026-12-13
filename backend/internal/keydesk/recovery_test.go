package keydesk

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
)

type recoveryFixture struct {
	*vault
	t     *testing.T
	key   []byte
	old   store.DesktopPage
	saved int
	stale bool
}

func testRecovery(t *testing.T) *recoveryFixture {
	key := make([]byte, 32)
	rand.Read(key)
	st, err := store.Open(filepath.Join(t.TempDir(), "local.db"), key, store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	v := &vault{db: st.DB(), st: st, device: "test", user: store.User{ID: 7}, notify: func(string, string, int64) {}}
	f := &recoveryFixture{vault: v, t: t, key: key}
	f.exec(initReplica)
	f.exec("INSERT INTO desk_kv VALUES('initialized','1')")
	if err := v.init(); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO users(id,username,pw_hash,created_at) VALUES(7,'sync-user','!offline','2020-01-01T00:00:00Z');
 INSERT INTO grp(id,name,sort) VALUES(12,'test',1);
 INSERT INTO record(id,username,password,group_id,created_at,updated_at) VALUES
 (1,'shared','site-before',12,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z'),
 (2,'shared-2','unchanged',12,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z');`)
	f.old, err = st.DesktopChanges(context.Background(), 7, store.DesktopCursor{}, 500)
	if err != nil || f.old.More {
		t.Fatal(err)
	}
	f.exec(`UPDATE record SET password='private-local-only' WHERE id=1;
 INSERT INTO record(id,username,group_id,created_at,updated_at) VALUES(3,'local-only',12,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z');
 INSERT INTO record_draft(id,user_id,record_id,revision,form,import_text,updated_at) VALUES('01111111-1111-1111-1111-111111111111',7,2,1,'{}','draft-only','2020-01-01T00:00:00Z');
 INSERT INTO outlook_mailbox(id,email,source_line) VALUES(9,'test@invalid.example','test@invalid.example');
 INSERT INTO desk_archive SELECT token,seq,kind,id,uid,at,actor,device,op,data FROM desktop_journal WHERE full=1;
 INSERT INTO desk_remote SELECT kind,id,uid,data FROM desktop_head;
 INSERT INTO desk_kv VALUES('recovery','needed');`)
	f.cursor, err = st.DesktopCursor(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	f.exec("INSERT INTO desk_kv VALUES('cursor',?)", encode(f.cursor))
	f.old.Cursor.Generation = newID()
	return f
}
func (f *recoveryFixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.db.Exec(sql, args...); err != nil {
		f.t.Fatal(err)
	}
}
func (f *recoveryFixture) check(q string) {
	f.t.Helper()
	var ok bool
	if err := f.db.QueryRow("SELECT " + q).Scan(&ok); err != nil || !ok {
		f.t.Fatal(q, err)
	}
}
func (f *recoveryFixture) call(_ context.Context, op string, b store.DesktopBatch, out any) error {
	switch op {
	case "pull":
		p := f.old
		if b.Cursor.Seq == 0 {
			p.More = true
			first := p.Changes[0]
			p.Changes = p.Changes[:1]
			p.Cursor.Seq, p.Cursor.Token = first.Seq, first.Token
		} else {
			if b.Cursor.Token != p.Changes[0].Token {
				f.t.Fatal("wrong second page cursor")
			}
			p.Changes = p.Changes[1:]
		}
		*out.(*store.DesktopPage) = p
	case "checkpoint":
		if b.Cursor != f.old.Cursor {
			f.t.Fatal("wrong checkpoint")
		}
		if f.stale {
			return store.ErrDesktopReset
		}
		f.saved++
		return json.Unmarshal([]byte(`{"saved":true}`), out)
	default:
		f.t.Fatal("unexpected RPC", op)
	}
	return nil
}

func (f *recoveryFixture) preview() recoveryList {
	f.t.Helper()
	if err := f.prepareRecovery(context.Background(), f.call); err != nil {
		f.t.Fatal(err)
	}
	out, err := f.recoveryPreview()
	if err != nil {
		f.t.Fatal(err)
	}
	return out.(recoveryList)
}

func TestRecoveryConfirmation(t *testing.T) {
	ctx := context.Background()
	f := testRecovery(t)
	p := f.preview()
	seen := map[string]bool{}
	var ids []string
	for _, item := range p.Items {
		seen[item.Kind] = true
		if item.Action == "history" {
			seen["history"] = true
			ids = append(ids, item.ID)
		}
		if item.Kind == "record" && item.Entity == "1" {
			ids = append(ids, item.ID)
		}
	}
	for _, kind := range []string{"history", "record", "record_draft", "outlook_mailbox"} {
		if !seen[kind] {
			t.Fatal("missing preview", kind)
		}
	}
	if err := f.recover(ctx, f.call, p.Token, []string{"unknown"}); !errors.Is(err, errRecoveryChanged) {
		t.Fatal("invalid selection", err)
	}
	if f.saved != 0 {
		t.Fatal("site changed before confirmation")
	}
	f.check(`(SELECT count(*) FROM desk_pending)=0 AND (SELECT count(*) FROM desk_recovery_site)>0 AND (SELECT count(*) FROM desk_recovery_local)>0`)
	if err := f.recover(ctx, f.call, p.Token, ids); err != nil {
		t.Fatal(err)
	}
	if f.saved != 1 || f.get("recovery") != "" || f.cursor != f.old.Cursor {
		t.Fatal("unexpected checkpoint")
	}
	f.check(`(SELECT password FROM record WHERE id=1)='private-local-only' AND NOT EXISTS(SELECT 1 FROM record WHERE id=3)`)
	f.check(`(SELECT count(*) FROM desk_pending WHERE kind='record')=1 AND EXISTS(SELECT 1 FROM desk_pending WHERE kind='desktop_event' AND json_extract(json_extract(next,'$.body'),'$.type')='recovered')`)
	f.check(`NOT EXISTS(SELECT 1 FROM record_draft) AND NOT EXISTS(SELECT 1 FROM outlook_mailbox)`)
	if err := f.recover(ctx, f.call, p.Token, ids); !errors.Is(err, errRecoveryChanged) || f.saved != 1 {
		t.Fatal("replayed confirmation")
	}
	paths, err := filepath.Glob(filepath.Join(filepath.Dir(f.st.Path()), "backups", "desktop-recovery-*.db"))
	if err != nil || len(paths) != 1 {
		t.Fatal("missing backup", err)
	}
	file, err := os.ReadFile(paths[0])
	if err != nil || bytes.Contains(file, []byte("private-local-only")) {
		t.Fatal("unprotected backup", err)
	}
	s, err := store.Open(paths[0], f.key, store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var raw string
	if err = s.DB().QueryRow("SELECT import_text FROM record_draft").Scan(&raw); err != nil || raw != "draft-only" {
		t.Fatal("backup contents", err)
	}
}

func TestRecoveryCursorAndIdentity(t *testing.T) {
	f := testRecovery(t)
	p := f.preview()
	f.stale = true
	before := f.cursor
	if err := f.recover(context.Background(), f.call, p.Token, nil); !errors.Is(err, store.ErrDesktopReset) || f.get("recovery") != "needed" || f.cursor != before {
		t.Fatal("stale snapshot accepted", err)
	}
	f.check("(SELECT count(*) FROM record)=3")
	for i, c := range f.old.Changes {
		if c.Kind == "users" {
			f.old.Changes[i].UID = newID()
		}
	}
	if err := f.prepareRecovery(context.Background(), f.call); !errors.Is(err, errRecoveryOwner) {
		t.Fatal("login ID reused", err)
	}
}

func TestRecoveryReusedID(t *testing.T) {
	f := testRecovery(t)
	for i, c := range f.old.Changes {
		if c.Kind == "record" && c.ID == "1" {
			f.old.Changes[i].UID = newID()
		}
	}
	f.exec(`INSERT INTO desk_pending(op,kind,id,uid,base,next) SELECT ?,kind,id,uid,'null',data FROM desktop_head WHERE kind='record_draft'`, newID())
	p := f.preview()
	var ids []string
	for _, i := range p.Items {
		if i.Kind == "record" && i.Entity == "1" {
			ids = append(ids, i.ID)
		}
	}
	if len(ids) != 1 {
		t.Fatal("missing reused ID")
	}
	if err := f.recover(context.Background(), f.call, p.Token, ids); err != nil {
		t.Fatal(err)
	}
	f.check(`(SELECT password FROM record WHERE id=1)='site-before'`)
	f.check(`EXISTS(SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op) JOIN desk_remote r USING(kind,id) WHERE p.kind='record' AND p.uid<>r.uid AND json_extract(p.next,'$.password')='private-local-only')`)
	f.check(`EXISTS(SELECT 1 FROM desk_pending WHERE kind='record_draft')`)
}

func TestRecoveryReusedReference(t *testing.T) {
	f := testRecovery(t)
	for i, c := range f.old.Changes {
		if c.Kind == "record" && c.ID == "2" {
			f.old.Changes[i].UID = newID()
		}
	}
	p := f.preview()
	var ids []string
	for _, i := range p.Items {
		if i.Kind == "record_draft" && i.Action == "restore" {
			ids = append(ids, i.ID)
		}
	}
	if len(ids) != 1 {
		t.Fatal("missing draft")
	}
	if err := f.recover(context.Background(), f.call, p.Token, ids); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op) WHERE p.kind='record_draft' AND json_extract(c.body,'$.reason') LIKE '关联编号%')`)
	f.check(`NOT EXISTS(SELECT 1 FROM record_draft)`)
}

func TestRecoveryAtomicFailure(t *testing.T) {
	f := testRecovery(t)
	p := f.preview()
	var ids []string
	for _, i := range p.Items {
		if i.Kind == "record" && i.Local != nil && i.Action == "restore" {
			ids = append(ids, i.ID)
		}
	}
	if len(ids) == 0 {
		t.Fatal("missing local change")
	}
	f.exec(`CREATE TRIGGER break_recovery BEFORE DELETE ON record_draft
 BEGIN SELECT RAISE(ABORT, 'simulated local failure'); END;`)
	old := f.cursor
	if err := f.recover(context.Background(), f.call, p.Token, ids); err == nil || f.saved != 1 || f.get("recovery") != p.Token || f.cursor != old {
		t.Fatal("failure advanced recovery", err)
	}
	f.check(`(SELECT password FROM record WHERE id=1)='private-local-only' AND (SELECT count(*) FROM record_draft)=1 AND (SELECT count(*) FROM desk_pending)=0`)
	f.check(`(SELECT count(*) FROM desk_recovery_site)>0 AND (SELECT count(*) FROM desk_recovery_local)>0`)
	f.exec("DROP TRIGGER break_recovery")
	if err := f.recover(context.Background(), f.call, p.Token, ids); err != nil {
		t.Fatal(err)
	}
	// The first post-restore version must be a fresh full checkpoint.
	f.exec("UPDATE record SET password='newer' WHERE id=1")
	f.check(`(SELECT full FROM desktop_journal WHERE kind='record' AND id=1 ORDER BY seq DESC LIMIT 1)=1`)
}

func (f *recoveryFixture) websiteRow(kind, uid string, row store.DesktopRow) {
	f.t.Helper()
	if uid == "" {
		uid = newID()
	}
	f.old.Cursor.Seq++
	f.old.Cursor.Token = newID()
	c := store.DesktopChange{
		Seq: f.old.Cursor.Seq, Token: f.old.Cursor.Token, Kind: kind, UID: uid, ID: store.DesktopKey(row, kind),
		Data: json.RawMessage(encode(row)), Revision: 1, At: now(),
	}
	f.old.Changes = append(f.old.Changes, c)
}

func (f *recoveryFixture) keepWebsite(kind string) {
	f.t.Helper()
	var op string
	if err := f.db.QueryRow("SELECT op FROM desk_conflict WHERE json_extract(body,'$.kind')=?", kind).Scan(&op); err != nil {
		f.t.Fatal(err)
	}
	ctx := context.Background()
	if err := f.resolve(ctx, params{ID: op, Choices: map[string]string{"$": "local"}}); err == nil {
		f.t.Fatal("unsafe override allowed")
	}
	if err := f.resolve(ctx, params{ID: op, Choices: map[string]string{"$": "remote"}}); err != nil {
		f.t.Fatal(err)
	}
	if err := f.applyPage(ctx, store.DesktopPage{Cursor: f.cursor}); err != nil {
		f.t.Fatal(err)
	}
}

func TestRecoveryDuplicateGroupDoesNotReparent(t *testing.T) {
	f := testRecovery(t)
	f.exec(`INSERT INTO grp(id,name,sort) VALUES(14,'duplicate',2); UPDATE record SET group_id=14 WHERE id=3;`)
	f.websiteRow("grp", "", store.DesktopRow{"id": int64(40), "name": "duplicate", "sort": 1})
	p := f.preview()
	var ids []string
	for _, i := range p.Items {
		if i.Action == "restore" && i.Local != nil && (i.Kind == "grp" || i.Kind == "record") {
			ids = append(ids, i.ID)
		}
	}
	if err := f.recover(context.Background(), f.call, p.Token, ids); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM grp WHERE id=40 AND name='duplicate') AND NOT EXISTS(SELECT 1 FROM grp WHERE id=14)`)
	f.check(`EXISTS(SELECT 1 FROM desk_conflict WHERE json_extract(body,'$.next.id')=14 AND json_extract(body,'$.remote.id')=40)`)
	f.check(`EXISTS(SELECT 1 FROM desk_conflict WHERE json_extract(body,'$.kind')='record' AND json_extract(body,'$.next.group_id')=14)`)
	f.check(`NOT EXISTS(SELECT 1 FROM record WHERE id=3 OR group_id=40) AND EXISTS(SELECT 1 FROM record WHERE password='private-local-only')`)
	f.keepWebsite("grp")
	f.keepWebsite("record")
	f.check(`NOT EXISTS(SELECT 1 FROM desk_conflict) AND NOT EXISTS(SELECT 1 FROM desk_dirty d WHERE NOT EXISTS(SELECT 1 FROM desk_pending p WHERE p.kind=d.kind AND p.id=d.id))`)
}

func TestRecoveryMailboxClaims(t *testing.T) {
	for _, mode := range []string{"address", "recipient", "same-uid", "pending"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			f := testRecovery(t)
			uid, stock, err := store.DesktopHead(ctx, f.db, "outlook_mailbox", "9")
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "address", "pending":
				f.websiteRow("outlook_mailbox", "", store.DesktopRow{"id": int64(52), "email": "TEST@invalid.example", "source_line": "website-stock", "record_id": nil, "record_version": nil, "used_at": nil})
			case "recipient":
				f.websiteRow("outlook_mailbox", uid, stock)
				f.websiteRow("outlook_mailbox", "", store.DesktopRow{"id": int64(52), "email": "other@invalid.example", "source_line": "website-stock", "record_id": 1, "record_version": 1, "used_at": now()})
			case "same-uid":
				stock["record_id"], stock["record_version"], stock["used_at"] = 2, 1, now()
				f.websiteRow("outlook_mailbox", uid, stock)
			}
			f.exec("UPDATE outlook_mailbox SET record_id=1,record_version=1,used_at=? WHERE id=9", now())
			if mode == "pending" {
				f.exec(`INSERT INTO desk_pending(op,kind,id,uid,base,next) SELECT ?,kind,id,uid,'null',data FROM desktop_head WHERE kind='outlook_mailbox'`, newID())
			}
			p := f.preview()
			var ids []string
			for _, i := range p.Items {
				if mode != "pending" && i.Action == "restore" && i.Local != nil && (i.Kind == "outlook_mailbox" || i.Kind == "record" && i.Entity == "1") {
					ids = append(ids, i.ID)
				}
			}
			if err = f.recover(ctx, f.call, p.Token, ids); err != nil {
				t.Fatal(err)
			}
			f.check(`(SELECT count(*) FROM desk_conflict)=1 AND EXISTS(SELECT 1 FROM desk_conflict WHERE json_extract(body,'$.kind')='outlook_mailbox' AND json_extract(body,'$.next.record_id')=1)`)
			f.check(`NOT EXISTS(SELECT 1 FROM outlook_mailbox WHERE used_at IS NULL) AND (SELECT password FROM record WHERE id=1)='site-before'`)
			if mode != "same-uid" {
				f.check(`EXISTS(SELECT 1 FROM desk_conflict WHERE json_extract(body,'$.remote.source_line')='website-stock')`)
			}
			if err = f.applyPage(ctx, store.DesktopPage{Cursor: f.cursor}); err != nil {
				t.Fatal(err)
			}
			f.check(`NOT EXISTS(SELECT 1 FROM outlook_mailbox WHERE used_at IS NULL)`)
			f.keepWebsite("outlook_mailbox")
			f.check(`NOT EXISTS(SELECT 1 FROM desk_dirty) AND NOT EXISTS(SELECT 1 FROM desk_pending WHERE kind IN ('record','outlook_mailbox'))`)
			switch mode {
			case "recipient":
				f.check(`EXISTS(SELECT 1 FROM outlook_mailbox WHERE id=52 AND record_id=1) AND EXISTS(SELECT 1 FROM outlook_mailbox WHERE id=9 AND used_at IS NULL)`)
			case "same-uid":
				f.check(`EXISTS(SELECT 1 FROM outlook_mailbox WHERE id=9 AND record_id=2)`)
			default:
				f.check(`EXISTS(SELECT 1 FROM outlook_mailbox WHERE id=52 AND used_at IS NULL) AND NOT EXISTS(SELECT 1 FROM outlook_mailbox WHERE id=9)`)
			}
		})
	}
}
