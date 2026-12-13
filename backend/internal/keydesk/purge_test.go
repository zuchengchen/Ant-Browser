package keydesk

import (
	"context"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
)

func TestPurgeRecoveredDraftCopies(t *testing.T) {
	f := testRecovery(t)
	const id = "01111111-1111-1111-1111-111111111111"
	uid, original, err := store.DesktopHead(context.Background(), f.db, "record_draft", id)
	if err != nil || uid == "" {
		t.Fatal(err)
	}
	for _, entry := range []struct{ key, uid string }{{"purged", uid}, {"retained", newID()}} {
		body := encode(map[string]any{"type": "recovered", "change": map[string]any{"kind": "record_draft", "uid": entry.uid, "id": id, "data": original}})
		f.exec("INSERT INTO desktop_event(id,user_id,device,at,body) VALUES(?,?,?,?,?)", entry.key, f.user.ID, f.device, now(), body)
	}
	f.exec(`UPDATE record_draft SET deleted=1,record_id=null,form='{}',import_text='';
 INSERT OR REPLACE INTO desk_remote SELECT kind,id,uid,data FROM desktop_head;
 INSERT INTO desk_archive SELECT token,seq,kind,id,uid,at,actor,device,op,data FROM desktop_journal WHERE kind='desktop_event';`)
	tip, err := f.st.DesktopCursor(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	event := encode(map[string]any{"body": encode(map[string]string{"type": "purge", "uid": uid, "entity": id})})
	for range 2 {
		tx, err := f.db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		if err = f.handleEvent(tx, event); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
		if err = tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	f.check(`NOT EXISTS(SELECT 1 FROM desk_pending) AND (SELECT quiet FROM desktop_context)=0`)
	f.check(`(SELECT json_extract(body,'$.change.data.deleted') FROM desktop_event WHERE id='purged')=1`)
	for _, table := range []string{"desktop_head", "desktop_journal", "desk_remote", "desk_archive"} {
		f.check(`EXISTS(SELECT 1 FROM ` + table + ` WHERE kind='desktop_event' AND id='purged'
 AND json_extract(data,'$.body')=(SELECT body FROM desktop_event WHERE id='purged') AND instr(data,'draft-only')=0)`)
		f.check(`EXISTS(SELECT 1 FROM ` + table + ` WHERE kind='desktop_event' AND id='retained' AND instr(data,'draft-only')>0)`)
	}
	after, err := f.st.DesktopCursor(context.Background())
	if err != nil || tip != after {
		t.Fatal("cleanup created new history", err)
	}
}

func TestPurgeWaitsForDraftResolution(t *testing.T) {
	f := testRecovery(t)
	ctx := context.Background()
	const id = "01111111-1111-1111-1111-111111111111"
	uid, original, err := store.DesktopHead(ctx, f.db, "record_draft", id)
	if err != nil || uid == "" {
		t.Fatal(err)
	}
	op := newID()
	edit := store.DesktopEdit{Kind: "record_draft", ID: id, UID: uid, Base: original, Next: original}
	conflict := store.DesktopConflict{DesktopEdit: edit, Remote: original, Fields: []string{"$"}, Reason: "preserved"}
	f.exec("INSERT INTO desk_pending(op,kind,id,uid,base,next) VALUES(?,?,?,?,?,?)", op, edit.Kind, id, uid, encode(original), encode(original))
	f.exec("INSERT INTO desk_conflict(op,body,at) VALUES(?,?,?)", op, encode(conflict), now())
	for _, kind := range []string{"conflict", "resolution"} {
		body := map[string]any{"type": kind, "op": op, "conflict": conflict}
		if kind == "resolution" {
			body["choices"] = map[string]string{"$": "local"}
			body["result"] = original
		}
		f.exec("INSERT INTO desktop_event(id,user_id,device,at,body) VALUES(?,?,?,?,?)", kind, f.user.ID, f.device, now(), encode(body))
	}
	f.exec(`UPDATE desk_remote SET data=json_set(data,'$.deleted',1,'$.form','{}','$.import_text','','$.record_id',null)
 WHERE kind='record_draft';
 INSERT OR REPLACE INTO desk_remote SELECT kind,id,uid,data FROM desktop_head WHERE kind='desktop_event';
 INSERT INTO desk_archive SELECT token,seq,kind,id,uid,at,actor,device,op,data FROM desktop_journal WHERE kind='desktop_event';`)
	tx, err := f.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	event := encode(map[string]any{"body": encode(map[string]string{"type": "purge", "uid": uid, "entity": id})})
	if err = f.handleEvent(tx, event); err != nil {
		tx.Rollback()
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if f.get("purge:"+uid) == "" {
		t.Fatal("lost purge after cursor advance")
	}
	f.check(`EXISTS(SELECT 1 FROM desktop_event WHERE instr(body,'draft-only')>0)`)
	f.exec("DELETE FROM desk_pending WHERE uid=?", uid)
	if err = f.applyPage(ctx, store.DesktopPage{Cursor: f.cursor}); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM desktop_event WHERE instr(body,'draft-only')>0)`)
	f.exec(`DELETE FROM desk_conflict; INSERT INTO desk_dirty SELECT kind,id FROM desk_remote WHERE kind='record_draft';`)
	if err = f.applyPage(ctx, store.DesktopPage{Cursor: f.cursor}); err != nil {
		t.Fatal(err)
	}
	if f.get("purge:"+uid) != "" {
		t.Fatal("purge still pending")
	}
	f.check(`NOT EXISTS(SELECT 1 FROM desktop_event WHERE instr(body,'draft-only')>0)`)
	f.check(`EXISTS(SELECT 1 FROM desktop_event WHERE id='resolution'
 AND json_extract(body,'$.choices."$"')='local' AND json_extract(body,'$.result.deleted')=1
 AND json_extract(body,'$.conflict.reason')='preserved')`)
	for _, table := range []string{"desktop_head", "desktop_journal", "desk_remote", "desk_archive"} {
		f.check(`NOT EXISTS(SELECT 1 FROM ` + table + ` WHERE kind IN ('record_draft','desktop_event') AND instr(data,'draft-only')>0)`)
	}
}
