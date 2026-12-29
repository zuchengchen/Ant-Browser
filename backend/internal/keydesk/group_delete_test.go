package keydesk

import (
	"encoding/json"
	"net/http"
	"net/url"
	"testing"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
)

func TestDesktopDeleteGroupKeepsTrashAndQueuesMovesFirst(t *testing.T) {
	c, f, _ := loginFixture(t)
	c.wake = make(chan struct{}, 1)
	f.api = api.New(f.st, f.user, c.change)
	var fallbackID int64
	if err := f.db.QueryRow(`SELECT id FROM grp WHERE name='默认分组'`).Scan(&fallbackID); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO grp(id,name,sort) VALUES(98,'fixture-trash-group',10);
		INSERT INTO record(id,username,group_id,created_at,updated_at) VALUES
		(98,'group-fixture-older@example.invalid',98,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z'),
		(99,'group-fixture-newer@example.invalid',98,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z');`)
	trash := func(id int64) {
		t.Helper()
		if err := f.st.DeleteRecord(c.ctx, f.user.ID, id); err != nil {
			t.Fatal(err)
		}
	}
	request := func(method, path string, status int) Reply {
		t.Helper()
		reply := c.Request(method, path, "")
		if reply.Status != status {
			t.Fatalf("%s %s returned HTTP %d, want %d", method, path, reply.Status, status)
		}
		return reply
	}
	const groupPath = "/api/groups/98"
	trash(98)
	request(http.MethodDelete, groupPath, http.StatusConflict)
	trash(99)
	f.exec(`UPDATE record SET deleted_at='2020-02-01T00:00:00Z' WHERE id=98`)
	f.exec(`CREATE TEMP TABLE trash_before_group_delete AS
		SELECT id, deleted_at, version FROM record WHERE group_id=98`)
	f.exec(`CREATE TRIGGER fail_group_delete BEFORE DELETE ON grp WHEN OLD.id=98
		BEGIN SELECT RAISE(ABORT,'fixture failure deleting group'); END;`)
	request(http.MethodDelete, groupPath, http.StatusInternalServerError)
	f.check(`(SELECT count(*) FROM record WHERE group_id=98)=2
		AND EXISTS(SELECT 1 FROM grp WHERE id=98) AND NOT EXISTS(SELECT 1 FROM desk_pending)
		AND (SELECT op FROM desktop_context)=''`)
	if len(c.wake) != 0 {
		t.Fatal("rejected deletion signalled background delivery")
	}
	f.exec(`DROP TRIGGER fail_group_delete`)

	request(http.MethodDelete, groupPath, http.StatusNoContent)
	f.check(`NOT EXISTS(SELECT 1 FROM grp WHERE id=98)
		AND (SELECT count(*) FROM record r JOIN trash_before_group_delete b ON b.id=r.id
			JOIN grp g ON g.id=r.group_id
			WHERE g.name='默认分组' AND r.deleted_at=b.deleted_at AND r.version=b.version+1)=2`)
	if len(c.wake) != 1 {
		t.Fatal("successful group deletion did not signal background delivery")
	}
	batch, err := f.batch(c.ctx)
	if err != nil || batch.Op == "" || len(batch.Edits) != 3 {
		t.Fatalf("unexpected group deletion batch with %d edits: %v", len(batch.Edits), err)
	}
	moved := make(map[string]bool, 2)
	for _, edit := range batch.Edits[:2] {
		if edit.Kind != "record" || edit.Base["group_id"] != float64(98) ||
			edit.Next["group_id"] != float64(fallbackID) || edit.Base["deleted_at"] == nil ||
			edit.Next["deleted_at"] != edit.Base["deleted_at"] {
			t.Fatalf("invalid trash move before group deletion: kind %s ID %s", edit.Kind, edit.ID)
		}
		moved[edit.ID] = true
	}
	remove := batch.Edits[2]
	if !moved["98"] || !moved["99"] || remove.Kind != "grp" || remove.ID != "98" || remove.Next != nil {
		t.Fatal("batch must move both records before deleting the group")
	}
	reply := request(http.MethodGet, "/api/records?deleted=1&q="+url.QueryEscape("默认分组"), http.StatusOK)
	var list struct {
		Total int
		Items []store.Record
	}
	if err := json.Unmarshal([]byte(reply.Body), &list); err != nil || list.Total != 2 || len(list.Items) != 2 {
		t.Fatalf("trash search in the fallback group returned %d records: %v", list.Total, err)
	}
	if list.Items[0].DeletedAt == nil || list.Items[1].DeletedAt == nil {
		t.Fatal("a moved record unexpectedly left the trash")
	}
	reply = request(http.MethodPost, "/api/records/98/restore", http.StatusOK)
	var restored store.Record
	if err := json.Unmarshal([]byte(reply.Body), &restored); err != nil ||
		restored.ID != 98 || restored.GroupID != fallbackID || restored.DeletedAt != nil {
		t.Fatalf("could not restore a record into the fallback group: %v", err)
	}
}
