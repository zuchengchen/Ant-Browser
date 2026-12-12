package backend

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"
)

func TestMigrateBrowserStartupDefaultsOnce(t *testing.T) {
	const legacy = `browser:
  restore_last_session: false
  profiles:
    - profile_id: old-off
      profile_name: Off
      restore_last_session: disabled
    - profile_id: old-on
      profile_name: On
      restore_last_session: enabled
  default_start_urls: `
	for _, tc := range []struct {
		name, pages string
		want        []string
	}{
		{"empty", "[]", []string{config.ChatGPTHelpURL, config.OpenAIAnalyticsURL}},
		{
			"custom", "[https://example.org/, " + config.ChatGPTHelpURL + "]",
			[]string{"https://example.org/", config.ChatGPTHelpURL, config.OpenAIAnalyticsURL},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			path := filepath.Join(root, "config.yaml")
			if err := os.WriteFile(path, []byte(legacy+tc.pages), 0o600); err != nil {
				t.Fatal(err)
			}
			load := func() *config.Config {
				t.Helper()
				cfg, err := config.Load(path)
				if err != nil {
					t.Fatal(err)
				}
				return cfg
			}
			app, db := newProfileMigrationTestApp(t, root, load())
			if err := app.migrateToSQLite(); err != nil {
				t.Fatal(err)
			}
			if err := app.migrateBrowserStartupDefaults(db.GetConn()); err != nil {
				t.Fatal(err)
			}
			for _, cfg := range []*config.Config{app.config, load()} {
				b := cfg.Browser
				if !b.RestoreLastSession || !slices.Equal(b.DefaultStartURLs, tc.want) || b.StartupDefaultsVersion != config.BrowserStartupDefaultsVersion {
					t.Fatalf("migrated settings: restore=%t pages=%v version=%d", b.RestoreLastSession, b.DefaultStartURLs, b.StartupDefaultsVersion)
				}
				if len(b.Profiles) != 2 || b.Profiles[0].RestoreLastSession != browser.RestoreLastSessionFollow ||
					b.Profiles[1].RestoreLastSession != browser.RestoreLastSessionEnabled {
					t.Fatalf("legacy YAML profile modes did not migrate: %+v", b.Profiles)
				}
			}
			getProfile := func(id string) *browser.Profile {
				t.Helper()
				p, err := app.browserMgr.ProfileDAO.GetById(id)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			off := getProfile("old-off")
			if off.RestoreLastSession != browser.RestoreLastSessionFollow || !profileRestoreLastSession(off, app.config) {
				t.Fatalf("old disabled profile did not inherit restore: %q", off.RestoreLastSession)
			}
			if got := getProfile("old-on").RestoreLastSession; got != browser.RestoreLastSessionEnabled {
				t.Fatalf("old enabled override changed to %q", got)
			}

			// Both global and per-profile choices made after the upgrade must stick.
			settings := app.GetBrowserSettings()
			settings.RestoreLastSession = false
			settings.DefaultStartURLs = []string{"https://example.org/after-upgrade"}
			if err := app.SaveBrowserSettings(settings); err != nil {
				t.Fatal(err)
			}
			off.RestoreLastSession = browser.RestoreLastSessionDisabled
			if err := app.browserMgr.ProfileDAO.Upsert(off); err != nil {
				t.Fatal(err)
			}
			app.config = load()
			app.browserMgr.Config = app.config
			if err := app.migrateBrowserStartupDefaults(db.GetConn()); err != nil {
				t.Fatal(err)
			}
			if b := load().Browser; b.RestoreLastSession || !slices.Equal(b.DefaultStartURLs, settings.DefaultStartURLs) {
				t.Fatalf("second startup replaced user settings: restore=%t pages=%v", b.RestoreLastSession, b.DefaultStartURLs)
			}
			if got := getProfile("old-off").RestoreLastSession; got != browser.RestoreLastSessionDisabled {
				t.Fatalf("second startup replaced user override with %q", got)
			}
		})
	}
}

func TestMigrateBrowserStartupDefaultsWithExistingDatabaseAndMissingConfig(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "config.yaml")
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	app, db := newProfileMigrationTestApp(t, root, cfg)
	p := &browser.Profile{ProfileId: "old", ProfileName: "Existing", RestoreLastSession: browser.RestoreLastSessionDisabled}
	if err := app.browserMgr.ProfileDAO.Upsert(p); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateBrowserStartupDefaults(db.GetConn()); err != nil {
		t.Fatal(err)
	}
	app.browserMgr.InitData()
	if got := app.browserMgr.Profiles[p.ProfileId]; got == nil || got.RestoreLastSession != browser.RestoreLastSessionFollow {
		t.Fatalf("old profile failed to inherit the new default: %+v", got)
	}
	saved, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if b := saved.Browser; b.StartupDefaultsVersion != config.BrowserStartupDefaultsVersion || !b.RestoreLastSession ||
		!slices.Equal(b.DefaultStartURLs, config.DefaultBrowserStartURLs()) {
		t.Fatalf("expected migrated defaults on disk: restore=%t pages=%v version=%d", b.RestoreLastSession, b.DefaultStartURLs, b.StartupDefaultsVersion)
	}
}

func TestNewProfileInheritsRestoreAndOpenAIStartPages(t *testing.T) {
	app, _ := newProfileMigrationTestApp(t, t.TempDir(), config.DefaultConfig())
	p, err := app.browserMgr.Create(browser.ProfileInput{ProfileName: "New"})
	if err != nil {
		t.Fatal(err)
	}
	restore := profileRestoreLastSession(p, app.config)
	if p.RestoreLastSession != browser.RestoreLastSessionFollow || !restore {
		t.Fatalf("new profile restore mode=%q, effective=%t", p.RestoreLastSession, restore)
	}
	launch, deferred, newTabs := buildBrowserLaunchTargets(nil, app.browserDefaultStartURLs(), false, restore, browserLightStartEnabled(app.config))
	want := []string{
		"https://help.openai.com/en/collections/3742473-chatgpt",
		"https://platform.openai.com/settings/organization/analytics/overview",
	}
	if len(launch) != 0 || !newTabs || !slices.Equal(deferred, want) {
		t.Fatalf("expected restore followed by two new tabs, got launch=%v deferred=%v newTabs=%t", launch, deferred, newTabs)
	}
}

func TestStartupSettingsSaveFailureKeepsPreviousProfileMode(t *testing.T) {
	root := t.TempDir()
	cfg := &config.Config{}
	app, db := newProfileMigrationTestApp(t, root, cfg)
	profile := &browser.Profile{ProfileId: "old", ProfileName: "old", RestoreLastSession: browser.RestoreLastSessionDisabled}
	if err := app.browserMgr.ProfileDAO.Upsert(profile); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "config.yaml"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateBrowserStartupDefaults(db.GetConn()); err == nil {
		t.Fatal("expected configuration write to fail")
	}
	saved, err := app.browserMgr.ProfileDAO.GetById(profile.ProfileId)
	if err != nil {
		t.Fatal(err)
	}
	if saved.RestoreLastSession != browser.RestoreLastSessionDisabled || cfg.Browser.StartupDefaultsVersion != 0 || cfg.Browser.RestoreLastSession {
		t.Fatal("failed upgrade changed instance or global settings")
	}
}

func TestExplicitLaunchURLsRespectSkipDefaults(t *testing.T) {
	const customURL = "https://example.org/custom"
	defaults := append(config.DefaultBrowserStartURLs(), "https://example.org/bookmark")
	for _, tc := range []struct {
		extra []string
		skip  bool
		want  []string
	}{
		{[]string{customURL}, false, []string{customURL, config.ChatGPTHelpURL, config.OpenAIAnalyticsURL}},
		{[]string{config.ChatGPTHelpURL}, false, config.DefaultBrowserStartURLs()},
		{[]string{"about:blank"}, true, []string{"about:blank"}},
		{nil, true, nil},
		{nil, false, defaults},
	} {
		launch, deferred, _ := buildBrowserLaunchTargets(tc.extra, defaults, tc.skip, true, true)
		if len(launch) != 0 || !slices.Equal(deferred, tc.want) {
			t.Errorf("extra=%v skip=%v launch=%v deferred=%v, want deferred=%v", tc.extra, tc.skip, launch, deferred, tc.want)
		}
	}
}
