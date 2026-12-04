package backend

import (
	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/database"
	"path/filepath"
	"slices"
	"testing"
)

func TestMigrateToSQLiteFiltersDeletedDefaultBookmarks(t *testing.T) {
	root := t.TempDir()
	db, err := database.NewDB(filepath.Join(root, "app.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		t.Fatal(err)
	}

	bookmarkDAO := browser.NewSQLiteBookmarkDAO(db.GetConn())
	if err := bookmarkDAO.ReplaceAll([]config.BrowserBookmark{{Name: "Ping0", URL: "https://ping0.cc/"}}); err != nil {
		t.Fatal(err)
	}
	if err := bookmarkDAO.ReplaceAll(nil); err != nil {
		t.Fatal(err)
	}

	app := NewApp(root)
	app.db = db
	app.config = config.DefaultConfig()
	app.config.Browser.DefaultBookmarks = nil
	app.config.Browser.DeletedBookmarkURLs = []string{"https://www.google.com/", "https://OUTLOOK.live.com/MAIL/?prompt=select_account"}
	app.browserMgr = browser.NewManager(app.config, app.appRoot)
	app.browserMgr.CoreDAO = browser.NewSQLiteCoreDAO(db.GetConn())
	app.browserMgr.ProxyDAO = browser.NewSQLiteProxyDAO(db.GetConn())
	app.browserMgr.ProfileDAO = browser.NewSQLiteProfileDAO(db.GetConn())
	app.browserMgr.BookmarkDAO = bookmarkDAO
	app.browserMgr.ProxyVirtualGroupDAO = browser.NewSQLiteProxyVirtualGroupDAO(db.GetConn())

	if err := app.migrateToSQLite(); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateToSQLite(); err != nil {
		t.Fatal(err)
	}
	bookmarks, err := bookmarkDAO.List()
	if err != nil {
		t.Fatal(err)
	}
	if containsBookmarkURL(bookmarks, "https://www.google.com/") {
		t.Fatalf("config-deleted default bookmark was initialized: %#v", bookmarks)
	}
	if containsBookmarkURL(bookmarks, "https://ping0.cc/") {
		t.Fatalf("SQLite-deleted default bookmark was initialized: %#v", bookmarks)
	}
	if containsBookmarkURL(bookmarks, browser.OutlookBookmarkURL) {
		t.Fatalf("legacy Outlook deletion marker was ignored: %#v", bookmarks)
	}
	if !containsBookmarkURL(bookmarks, fingerprintCheckBookmarkURL) {
		t.Fatalf("protected fingerprint bookmark was not initialized: %#v", bookmarks)
	}

	deletedURLs, err := bookmarkDAO.DeletedURLs()
	if err != nil {
		t.Fatal(err)
	}
	if len(deletedURLs) != 3 || !containsStringValue(deletedURLs, "https://ping0.cc/") ||
		!containsStringValue(deletedURLs, "https://www.google.com/") || !containsStringValue(deletedURLs, "https://outlook.live.com/mail") {
		t.Fatalf("deletion markers after migration = %#v", deletedURLs)
	}
}

func TestMigrateToSQLiteUpdatesLegacyOutlookBookmarkInPlace(t *testing.T) {
	app, db := newProfileMigrationTestApp(t, t.TempDir(), config.DefaultConfig())
	bookmarkDAO := browser.NewSQLiteBookmarkDAO(db.GetConn())
	initial := []BrowserBookmark{
		{Name: "My Outlook", URL: "https://outlook.live.com/mail/?prompt=select_account", OpenOnStart: true},
		{Name: "ChatGPT", URL: browser.ChatGPTBookmarkURL},
		{Name: "Custom Outlook", URL: "https://outlook.live.com/mail/?prompt=login"},
	}
	if err := bookmarkDAO.ReplaceAll(initial); err != nil {
		t.Fatal(err)
	}
	if _, err := db.GetConn().Exec(`UPDATE browser_bookmarks SET id = 71, sort_order = -5 WHERE url = ?`, initial[0].URL); err != nil {
		t.Fatal(err)
	}
	const customDeletion = "https://outlook.live.com/mail/?Prompt=select_account"
	if _, err := db.GetConn().Exec(`INSERT INTO browser_bookmark_deletions (url) VALUES (?), (?), (?), (?)`,
		"https://outlook.live.com/MAIL", "HTTPS://outlook.live.com/mail/", initial[0].URL, customDeletion); err != nil {
		t.Fatal(err)
	}
	if err := app.migrateToSQLite(); err != nil {
		t.Fatal(err)
	}
	bookmarks, err := bookmarkDAO.List()
	if err != nil {
		t.Fatal(err)
	}
	want := slices.Clone(initial)
	want[0].URL = "https://outlook.live.com/mail"
	if !slices.Equal(bookmarks, want) {
		t.Fatalf("migrated bookmarks = %#v, want %#v", bookmarks, want)
	}
	var migratedURL string
	if err := db.GetConn().QueryRow(`SELECT url FROM browser_bookmarks WHERE id = 71 AND sort_order = -5`).Scan(&migratedURL); err != nil || migratedURL != want[0].URL {
		t.Fatalf("original Outlook row after migration = %q, %v", migratedURL, err)
	}
	deletedURLs, err := bookmarkDAO.DeletedURLs()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(deletedURLs, []string{customDeletion}) {
		t.Fatalf("remaining deletion markers = %#v, want only %q", deletedURLs, customDeletion)
	}
}

func TestMigrateToSQLiteMergesOutlookBookmarkAliases(t *testing.T) {
	app, db := newProfileMigrationTestApp(t, t.TempDir(), config.DefaultConfig())
	if _, err := db.GetConn().Exec(`INSERT INTO browser_bookmarks (id, name, url, sort_order, open_on_start) VALUES
		(41, 'Old entry', 'https://outlook.live.com/mail/?prompt=select_account', 2, 1),
		(42, 'Older entry', 'HTTPS://OUTLOOK.LIVE.COM/MAIL/', 3, 0),
		(43, 'Custom inbox', 'https://outlook.live.com/mail/0/inbox', 6, 0),
		(44, 'My mail', 'https://outlook.live.com/mail', 9, 0)`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := app.migrateToSQLite(); err != nil {
			t.Fatal(err)
		}
	}
	bookmarks, err := app.browserMgr.BookmarkDAO.List()
	if err != nil {
		t.Fatal(err)
	}
	want := []BrowserBookmark{
		{Name: "Custom inbox", URL: "https://outlook.live.com/mail/0/inbox"},
		{Name: "My mail", URL: "https://outlook.live.com/mail", OpenOnStart: true},
	}
	if !slices.Equal(bookmarks, want) {
		t.Fatalf("bookmarks after merging Outlook aliases = %#v, want %#v", bookmarks, want)
	}
	var count int
	if err := db.GetConn().QueryRow(`SELECT COUNT(*) FROM browser_bookmarks
		WHERE (id = 43 AND sort_order = 6) OR (id = 44 AND sort_order = 9)`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("rows retained in their original positions = %d, %v", count, err)
	}
}

func TestBookmarkSaveAllowsVerificationBookmarksToBeRemovedAndReset(t *testing.T) {
	root := t.TempDir()
	app := NewApp(root)
	app.config = config.DefaultConfig()
	app.config.Browser.DefaultBookmarks = append([]config.BrowserBookmark{}, defaultBookmarkList...)
	app.browserMgr = browser.NewManager(app.config, app.appRoot)

	if err := app.BookmarkSave([]BrowserBookmark{{Name: "Google", URL: "https://www.google.com/"}}); err != nil {
		t.Fatal(err)
	}
	for _, verificationURL := range []string{
		"https://ippure.com/",
		"https://iplark.com/",
		"https://ping0.cc/",
	} {
		if containsBookmarkURL(app.BookmarkList(), verificationURL) {
			t.Fatalf("verification bookmark %q was automatically restored: %#v", verificationURL, app.BookmarkList())
		}
	}

	savedConfig, err := config.Load(filepath.Join(root, "config.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	restartedApp := NewApp(root)
	restartedApp.config = savedConfig
	restartedApp.browserMgr = browser.NewManager(savedConfig, restartedApp.appRoot)
	if containsBookmarkURL(restartedApp.BookmarkList(), "https://ping0.cc/") {
		t.Fatal("verification bookmark returned after config reload")
	}

	if err := restartedApp.BookmarkReset(); err != nil {
		t.Fatal(err)
	}
	if !containsBookmarkURL(restartedApp.BookmarkList(), "https://ping0.cc/") {
		t.Fatal("reset did not restore the default verification bookmark")
	}
	savedAfterReset, err := config.Load(filepath.Join(root, "config.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if len(savedAfterReset.Browser.DeletedBookmarkURLs) != 0 {
		t.Fatalf("deletion markers after reset = %#v, want none", savedAfterReset.Browser.DeletedBookmarkURLs)
	}
}

func containsStringValue(values []string, expected string) bool {
	for _, value := range values {
		if value == expected {
			return true
		}
	}
	return false
}
