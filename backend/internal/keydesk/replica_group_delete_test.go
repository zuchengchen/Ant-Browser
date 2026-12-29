package keydesk

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
)

func TestRemoteGroupDeletionWaitsForPendingRecordMove(t *testing.T) {
	f := testRecovery(t)
	ctx := context.Background()
	f.exec(`INSERT INTO grp(id,name,sort) VALUES(13,'fallback',2);
		UPDATE record SET group_id=13 WHERE id=3;
		UPDATE record SET deleted_at='2026-12-20T00:00:00Z' WHERE id IN (1,2)`)
	groupUID, _, err := store.DesktopHead(ctx, f.db, "grp", "12")
	if err != nil {
		t.Fatal(err)
	}
	cursor := f.cursor
	move := func(id string) store.DesktopChange {
		t.Helper()
		uid, row, err := store.DesktopHead(ctx, f.db, "record", id)
		if err != nil {
			t.Fatal(err)
		}
		row["group_id"] = 13
		cursor.Seq++
		cursor.Token = newID()
		return store.DesktopChange{Seq: cursor.Seq, Token: cursor.Token, Kind: "record", ID: id, UID: uid, Data: json.RawMessage(encode(row))}
	}
	first, second := move("1"), move("2")
	cursor.Seq++
	cursor.Token = newID()
	remove := store.DesktopChange{Seq: cursor.Seq, Token: cursor.Token, Kind: "grp", ID: "12", UID: groupUID, Deleted: true}

	// Restoring the first record offline conflicts with its website move.
	if err := f.beginLocalWrite(false); err != nil {
		t.Fatal(err)
	}
	f.exec("UPDATE record SET deleted_at=NULL,version=version+1 WHERE id=1")
	f.exec(resetContext)
	batch, err := f.batch(ctx)
	if err != nil || len(batch.Edits) != 1 {
		t.Fatalf("expected the pending restore, got %d edits, %v", len(batch.Edits), err)
	}
	remote, err := store.DecodeRow(first.Data)
	if err != nil {
		t.Fatal(err)
	}
	conflict := &store.DesktopConflict{DesktopEdit: batch.Edits[0], Remote: remote, Fields: []string{"$"}}
	if err = f.finish(ctx, batch, conflict); err != nil {
		t.Fatal(err)
	}
	if err = f.applyPage(ctx, store.DesktopPage{Cursor: cursor, Changes: []store.DesktopChange{first, second, remove}}); err != nil {
		t.Fatal(err)
	}
	if f.cursor != cursor {
		t.Fatal("the group tombstone prevented cursor advancement")
	}
	f.check(`EXISTS(SELECT 1 FROM grp WHERE id=12)
		AND EXISTS(SELECT 1 FROM record WHERE id=1 AND group_id=12 AND deleted_at IS NULL)
		AND EXISTS(SELECT 1 FROM record WHERE id=2 AND group_id=13 AND deleted_at IS NOT NULL)
		AND EXISTS(SELECT 1 FROM desk_remote JOIN desk_dirty USING(kind,id) WHERE kind='grp' AND id='12' AND data='null')`)
	// An empty pull is also safe while the local restore remains unresolved.
	if err = f.applyPage(ctx, store.DesktopPage{Cursor: cursor}); err != nil {
		t.Fatal(err)
	}

	if err = f.resolve(ctx, params{ID: batch.Op, Choices: map[string]string{"$": "remote"}}); err != nil {
		t.Fatal(err)
	}
	if err = f.applyPage(ctx, store.DesktopPage{Cursor: cursor}); err != nil {
		t.Fatal(err)
	}
	f.check(`NOT EXISTS(SELECT 1 FROM grp WHERE id=12)
		AND NOT EXISTS(SELECT 1 FROM desk_dirty)
		AND (SELECT count(*) FROM record WHERE id IN (1,2) AND group_id=13 AND deleted_at='2026-12-20T00:00:00Z')=2`)
}

func TestDesktopGroupDeletionOverSyncLimitRollsBack(t *testing.T) {
	c, f, _ := loginFixture(t)
	c.wake = make(chan struct{}, 1)
	f.api = api.New(f.st, f.user, c.change)
	f.exec(`UPDATE record SET deleted_at='2026-12-20T00:00:00Z' WHERE group_id=12;
		CREATE TRIGGER fill_group_delete_batch BEFORE DELETE ON grp WHEN OLD.id=12 BEGIN
			INSERT INTO desk_pending(op,kind,id,uid,base,next)
			SELECT op,'record',CAST(n AS TEXT),printf('fixture-%d',n),'null','null'
			FROM desktop_context, (
				WITH RECURSIVE edits(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM edits WHERE n<4997)
				SELECT n FROM edits
			) WHERE desktop_context.id=1;
		END;`)
	reply := c.Request(http.MethodDelete, "/api/groups/12", "")
	if reply.Status != http.StatusBadRequest || !strings.Contains(reply.Body, "请分批处理回收站记录后重试") {
		t.Fatalf("expected the group deletion sync limit error, got HTTP %d", reply.Status)
	}
	f.check(`EXISTS(SELECT 1 FROM grp WHERE id=12)
		AND (SELECT count(*) FROM record WHERE group_id=12 AND deleted_at IS NOT NULL)=3
		AND NOT EXISTS(SELECT 1 FROM desk_pending)
		AND (SELECT op FROM desktop_context)=''`)
	if len(c.wake) != 0 {
		t.Fatal("rolled-back group deletion signalled background delivery")
	}
}

func TestRemoteGroupHistoryReplaysAfterOfflineGroupDeletion(t *testing.T) {
	f := testRecovery(t)
	ctx := context.Background()
	f.exec(`INSERT INTO grp(id,name,sort) VALUES(13,'offline',2);
		UPDATE record SET deleted_at='2026-12-20T00:00:00Z' WHERE id=3`)
	groupUID, group, err := store.DesktopHead(ctx, f.db, "grp", "13")
	if err != nil {
		t.Fatal(err)
	}
	recordUID, record, err := store.DesktopHead(ctx, f.db, "record", "3")
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`DELETE FROM grp WHERE id=13`)

	cursor := f.cursor
	change := func(kind, id, uid string, row store.DesktopRow) store.DesktopChange {
		cursor.Seq++
		cursor.Token = newID()
		return store.DesktopChange{Seq: cursor.Seq, Token: cursor.Token, Kind: kind, ID: id,
			UID: uid, Data: json.RawMessage(encode(row)), Deleted: row == nil}
	}
	create := change("grp", "13", groupUID, group)
	record["group_id"] = 13
	inGroup := change("record", "3", recordUID, record)
	if err := f.applyPage(ctx, store.DesktopPage{Cursor: cursor, More: true, Changes: []store.DesktopChange{create, inGroup}}); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM grp JOIN record ON record.group_id=grp.id WHERE grp.id=13 AND record.id=3)
		AND EXISTS(SELECT 1 FROM desktop_journal WHERE kind='grp' AND id='13' AND revision=3 AND full=1 AND deleted=0)`)

	record["group_id"] = 12
	moved := change("record", "3", recordUID, record)
	remove := change("grp", "13", groupUID, nil)
	if err := f.applyPage(ctx, store.DesktopPage{Cursor: cursor, Changes: []store.DesktopChange{moved, remove}}); err != nil {
		t.Fatal(err)
	}
	f.check(`NOT EXISTS(SELECT 1 FROM grp WHERE id=13)
		AND EXISTS(SELECT 1 FROM record WHERE id=3 AND group_id=12 AND deleted_at='2026-12-20T00:00:00Z')
		AND EXISTS(SELECT 1 FROM desktop_journal WHERE kind='grp' AND id='13' AND revision=4 AND full=1 AND deleted=1)
		AND NOT EXISTS(SELECT 1 FROM desk_pending)`)
}
