package keydesk

import (
	"ant-chrome/backend/internal/keydesk/store"
	"errors"
	"testing"
)

func TestRestoreChecksBranchIdentities(t *testing.T) {
	f := testRecovery(t)
	f.exec("UPDATE desk_archive SET uid=? WHERE kind='record' AND id='2'", newID())
	draft := store.DesktopRow{"form": `{"group_id":12,"fields":{}}`, "record_id": 2.0, "base_version": 1.0}
	if err := f.checkRestoreReferences("record_draft", draft, ""); err != nil {
		t.Fatal(err)
	}
	if draft["record_id"] != nil || draft["base_version"] != nil {
		t.Fatal("wrong parent after restore")
	}
	f.exec("UPDATE desk_archive SET uid=? WHERE kind='grp' AND id='12'", newID())
	old := store.DesktopRow{"group_id": 12, "fields": "{}"}
	if err := f.checkRestoreReferences("record", old, ""); !errors.Is(err, errReference) {
		t.Fatal("reused group")
	}
	if err := f.checkRestoreReferences("record", old, "prefix"); err != nil {
		t.Fatal(err)
	}
}

func TestQueueRollsBackWithHistory(t *testing.T) {
	f := testRecovery(t)
	f.exec("UPDATE desktop_context SET op=?,device='test',actor=7", newID())
	f.exec("CREATE TRIGGER force_queue_failure BEFORE INSERT ON desk_pending BEGIN SELECT RAISE(ABORT,'disk fault'); END")
	f.exec("CREATE TEMP TABLE baseline AS SELECT max(seq) AS seq FROM desktop_journal")
	if _, err := f.db.Exec("UPDATE record SET prefix='never-saved' WHERE id=1"); err == nil {
		t.Fatal("expected failure")
	}
	f.check(`(SELECT prefix FROM record WHERE id=1)<>'never-saved' AND (SELECT count(*) FROM desk_pending)=0 AND (SELECT max(seq) FROM desktop_journal)=(SELECT seq FROM baseline)`)
}
