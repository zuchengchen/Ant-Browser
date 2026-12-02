package backend

import (
	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/database"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestMigrateToSQLitePreservesLegacyGroupTagsAndExplicitEmptyGroups(t *testing.T) {
	const legacy = `browser:
  profiles:
    - profile_id: legacy
      profile_name: Legacy profile
      tags: [Work, Research]
      restore_last_session: enabled
      memory_limit_mb: 768
    - profile_id: cleared
      profile_name: Cleared profile
      group_ids: []
      tags: [Obsolete]
`
	root := t.TempDir()
	configPath := filepath.Join(root, "config.yaml")
	if err := os.WriteFile(configPath, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := config.Load(configPath)
	if err != nil {
		t.Fatal(err)
	}
	manager := browser.NewManager(loaded, root)
	if _, err := manager.SetKeywords("legacy", []string{"file-save"}); err != nil {
		t.Fatal(err)
	}
	reloaded, err := config.Load(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(reloaded.Browser.Profiles) != 2 {
		t.Fatalf("file save dropped a profile: %v", reloaded.Browser.Profiles)
	}
	for _, profile := range reloaded.Browser.Profiles {
		switch profile.ProfileId {
		case "legacy":
			if profile.GroupIds != nil {
				t.Fatalf("legacy membership became explicit: %v", profile.GroupIds)
			}
		case "cleared":
			if profile.GroupIds == nil || len(profile.GroupIds) != 0 {
				t.Fatalf("explicitly cleared membership changed: %v", profile.GroupIds)
			}
		}
	}

	app, db := newProfileMigrationTestApp(t, root, reloaded)
	if _, err := db.GetConn().Exec(`CREATE TRIGGER reject_legacy_group BEFORE INSERT ON browser_profile_groups
		WHEN NEW.profile_id='legacy' BEGIN SELECT RAISE(ABORT, 'synthetic legacy migration failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateToSQLite(); err == nil || !strings.Contains(err.Error(), "synthetic legacy migration failure") {
		t.Fatalf("migrateToSQLite error = %v, want synthetic trigger failure", err)
	}
	var groups int
	if err := db.GetConn().QueryRow(`SELECT COUNT(*) FROM browser_groups`).Scan(&groups); err != nil || groups != 0 {
		t.Fatalf("failed migration retained created groups: count=%d error=%v", groups, err)
	}
	profiles, err := app.browserMgr.ProfileDAO.List()
	if err != nil || len(profiles) != 0 {
		t.Fatalf("failed migration retained profiles: profiles=%v error=%v", profiles, err)
	}
	if _, err := db.GetConn().Exec(`DROP TRIGGER reject_legacy_group`); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateToSQLite(); err != nil {
		t.Fatal(err)
	}
	imported, err := app.browserMgr.ProfileDAO.GetById("legacy")
	if err != nil || len(imported.GroupIds) != 2 || !containsStringValue(imported.Tags, "Work") || !containsStringValue(imported.Tags, "Research") ||
		!reflect.DeepEqual(imported.Keywords, []string{"file-save"}) || imported.MemoryLimitMB != 768 || imported.RestoreLastSession != "enabled" {
		t.Fatalf("legacy profile did not round-trip: profile=%+v error=%v", imported, err)
	}
	cleared, err := app.browserMgr.ProfileDAO.GetById("cleared")
	if err != nil || cleared.GroupIds == nil || len(cleared.GroupIds) != 0 || len(cleared.Tags) != 0 {
		t.Fatalf("explicit empty membership was resurrected: profile=%+v error=%v", cleared, err)
	}
}

func TestMigrateToSQLiteKeepsProfilesInTrashWhenActiveListIsEmpty(t *testing.T) {
	cfg := config.DefaultConfig()
	cfg.Browser.Profiles = []config.BrowserProfileConfig{
		{ProfileId: "trashed", ProfileName: "Legacy file copy", Tags: []string{"Unimported"}},
	}
	app, _ := newProfileMigrationTestApp(t, t.TempDir(), cfg)
	archived := &browser.Profile{
		ProfileId: "trashed", ProfileName: "Database copy", DeletedAt: "2026-11-12T00:00:00Z", Tags: []string{"Archived"},
	}
	if err := app.browserMgr.ProfileDAO.Upsert(archived); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateToSQLite(); err != nil {
		t.Fatal(err)
	}
	profiles, err := app.browserMgr.ProfileDAO.List()
	if err != nil || len(profiles) != 0 {
		t.Fatalf("migration unexpectedly created active profiles: profiles=%v error=%v", profiles, err)
	}
	saved, err := app.browserMgr.ProfileDAO.GetById(archived.ProfileId)
	if err != nil || saved.ProfileName != archived.ProfileName || saved.DeletedAt != archived.DeletedAt || !reflect.DeepEqual(saved.GroupIds, archived.GroupIds) {
		t.Fatalf("migration changed archived profile: profile=%+v error=%v", saved, err)
	}
}

func newProfileMigrationTestApp(t *testing.T, root string, cfg *config.Config) (*App, *database.DB) {
	t.Helper()
	db, err := database.NewDB(filepath.Join(root, "profiles.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}
	app := NewApp(root)
	app.config = cfg
	app.browserMgr = browser.NewManager(cfg, root)
	conn := db.GetConn()
	app.browserMgr.CoreDAO = browser.NewSQLiteCoreDAO(conn)
	app.browserMgr.ProxyDAO = browser.NewSQLiteProxyDAO(conn)
	app.browserMgr.ProfileDAO = browser.NewSQLiteProfileDAO(conn)
	app.browserMgr.BookmarkDAO = browser.NewSQLiteBookmarkDAO(conn)
	return app, db
}
