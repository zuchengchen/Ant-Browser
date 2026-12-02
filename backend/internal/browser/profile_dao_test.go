package browser

import (
	"ant-chrome/backend/internal/database"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSQLiteProfileDAOPersistsMemoryLimitMB(t *testing.T) {
	db, err := database.NewDB(filepath.Join(t.TempDir(), "profiles.db"))
	if err != nil {
		t.Fatalf("NewDB returned error: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if err := db.Migrate(); err != nil {
		t.Fatalf("Migrate returned error: %v", err)
	}

	dao := NewSQLiteProfileDAO(db.GetConn())
	profile := &Profile{
		ProfileId:       "profile-memory-limit",
		ProfileName:     "memory limit",
		ProxyMode:       ProxyModeDynamic,
		ProxyGroupName:  " mobile ",
		MemoryLimitMB:   768,
		FingerprintArgs: []string{},
		LaunchArgs:      []string{},
		Tags:            []string{},
		Keywords:        []string{},
		CreatedAt:       "2026-07-26T00:00:00Z",
		UpdatedAt:       "2026-07-26T00:00:00Z",
	}

	if err := dao.Upsert(profile); err != nil {
		t.Fatalf("Upsert returned error: %v", err)
	}

	stored, err := dao.GetById(profile.ProfileId)
	if err != nil {
		t.Fatalf("GetById returned error: %v", err)
	}
	if stored.MemoryLimitMB != profile.MemoryLimitMB {
		t.Fatalf("MemoryLimitMB = %d, want %d", stored.MemoryLimitMB, profile.MemoryLimitMB)
	}
	if stored.ProxyMode != ProxyModeDynamic || stored.ProxyGroupName != "mobile" {
		t.Fatalf("proxy selection = (%q, %q), want (%q, %q)", stored.ProxyMode, stored.ProxyGroupName, ProxyModeDynamic, "mobile")
	}

	listed, err := dao.List()
	if err != nil {
		t.Fatalf("List returned error: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("List length = %d, want 1", len(listed))
	}
	if listed[0].MemoryLimitMB != profile.MemoryLimitMB {
		t.Fatalf("listed MemoryLimitMB = %d, want %d", listed[0].MemoryLimitMB, profile.MemoryLimitMB)
	}
}

func TestSQLiteProfileDAOUpsertManyPersistsAllRecords(t *testing.T) {
	db, err := database.NewDB(filepath.Join(t.TempDir(), "profiles-batch.db"))
	if err != nil {
		t.Fatalf("NewDB returned error: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if err := db.Migrate(); err != nil {
		t.Fatalf("Migrate returned error: %v", err)
	}

	dao := NewSQLiteProfileDAO(db.GetConn())
	batch := []*Profile{
		{ProfileId: "batch-1", ProfileName: "one", FingerprintArgs: []string{}, LaunchArgs: []string{}, Tags: []string{}, Keywords: []string{}},
		{ProfileId: "batch-2", ProfileName: "two", FingerprintArgs: []string{}, LaunchArgs: []string{}, Tags: []string{}, Keywords: []string{}},
		{ProfileId: "batch-3", ProfileName: "three", FingerprintArgs: []string{}, LaunchArgs: []string{}, Tags: []string{}, Keywords: []string{}},
	}
	if err := dao.UpsertMany(batch); err != nil {
		t.Fatalf("UpsertMany returned error: %v", err)
	}

	listed, err := dao.List()
	if err != nil {
		t.Fatalf("List returned error: %v", err)
	}
	if len(listed) != len(batch) {
		t.Fatalf("List length = %d, want %d", len(listed), len(batch))
	}

	batch[0].ProfileName = "one-updated"
	if err := dao.UpsertMany(batch[:1]); err != nil {
		t.Fatalf("UpsertMany (update) returned error: %v", err)
	}
	stored, err := dao.GetById("batch-1")
	if err != nil {
		t.Fatalf("GetById returned error: %v", err)
	}
	if stored.ProfileName != "one-updated" {
		t.Fatalf("ProfileName = %q, want %q", stored.ProfileName, "one-updated")
	}
}

func TestSQLiteProfileDAOUpsertManyRollsBackRowsAndGroupMemberships(t *testing.T) {
	db, dao, groups, _ := instanceGroupDAOFixture(t)
	primary := instanceGroupDAOCreate(t, groups, "Primary", "")
	extra := instanceGroupDAOCreate(t, groups, "Extra", "")
	active := instanceGroupDAOProfile(t, dao, "active", []string{primary.GroupId, extra.GroupId}, false)
	deleted := instanceGroupDAOProfile(t, dao, "deleted", []string{primary.GroupId}, true)

	nextActive, nextDeleted := *active, *deleted
	nextActive.ProfileName = "updated active"
	nextActive.CoreId = " default "
	nextActive.GroupIds = nil
	nextActive.Tags = []string{"Legacy addition"}
	nextDeleted.ProfileName = "updated deleted"
	nextDeleted.GroupIds = []string{extra.GroupId}
	priorActive, priorDeleted := nextActive, nextDeleted
	batch := []*Profile{&nextActive, &nextDeleted}

	if _, err := db.GetConn().Exec(`CREATE TRIGGER reject_archive_membership
		BEFORE INSERT ON browser_profile_groups WHEN NEW.profile_id='deleted'
		BEGIN SELECT RAISE(ABORT, 'synthetic batch failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := dao.UpsertMany(batch); err == nil || !strings.Contains(err.Error(), "synthetic batch failure") {
		t.Fatalf("UpsertMany error = %v, want synthetic trigger failure", err)
	}
	if !reflect.DeepEqual(nextActive, priorActive) || !reflect.DeepEqual(nextDeleted, priorDeleted) {
		t.Fatalf("failed batch changed caller profiles: active=%+v deleted=%+v", nextActive, nextDeleted)
	}
	storedActive := instanceGroupDAOAssertIDs(t, dao, active.ProfileId, primary.GroupId, extra.GroupId)
	storedDeleted := instanceGroupDAOAssertIDs(t, dao, deleted.ProfileId, primary.GroupId)
	if storedActive.ProfileName != active.ProfileName || storedDeleted.ProfileName != deleted.ProfileName || storedDeleted.DeletedAt != deleted.DeletedAt {
		t.Fatalf("failed batch persisted changes: active=%+v deleted=%+v", storedActive, storedDeleted)
	}
	var addedGroups int
	if err := db.GetConn().QueryRow(`SELECT COUNT(*) FROM browser_groups WHERE group_name='Legacy addition'`).Scan(&addedGroups); err != nil || addedGroups != 0 {
		t.Fatalf("failed batch retained a created group: count=%d error=%v", addedGroups, err)
	}

	if _, err := db.GetConn().Exec(`DROP TRIGGER reject_archive_membership`); err != nil {
		t.Fatal(err)
	}
	if err := dao.UpsertMany(batch); err != nil {
		t.Fatal(err)
	}
	var legacyGroupID string
	if err := db.GetConn().QueryRow(`SELECT group_id FROM browser_groups WHERE group_name='Legacy addition'`).Scan(&legacyGroupID); err != nil {
		t.Fatal(err)
	}
	storedActive = instanceGroupDAOAssertIDs(t, dao, active.ProfileId, primary.GroupId, extra.GroupId, legacyGroupID)
	storedDeleted = instanceGroupDAOAssertIDs(t, dao, deleted.ProfileId, extra.GroupId)
	if storedActive.ProfileName != nextActive.ProfileName || nextActive.CoreId != "" || storedActive.CoreId != "" ||
		storedDeleted.ProfileName != nextDeleted.ProfileName || storedDeleted.DeletedAt != deleted.DeletedAt {
		t.Fatalf("recovered batch did not persist expected updates: active=%+v deleted=%+v", storedActive, storedDeleted)
	}
	instanceGroupDAOAssertStoredProjection(t, db, dao, active.ProfileId)
	instanceGroupDAOAssertStoredProjection(t, db, dao, deleted.ProfileId)
}
