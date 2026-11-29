package backend

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
	"github.com/gorilla/websocket"
)

func TestKeyPouchOpenResolvesStableProfileAndKeepsTheTemplateInPlace(t *testing.T) {
	app, db := startPersistenceTestApp(t)
	app.browserMgr.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
	const site = "https://example.invalid"
	device, err := keypouch.OpenDevice(t.TempDir(), "test", site, true)
	if err != nil {
		t.Fatal(err)
	}
	links, err := device.LoadProfileLinks()
	if err != nil {
		t.Fatal(err)
	}
	noPrompt := func() bool { t.Fatal("unnecessary association prompt"); return false }
	c := keyPouchOpenClaim{Action: "create-open", RecordID: 41, Email: "Test+Native@Example.invalid", GroupID: 3, GroupName: "Native group"}
	open := func() string {
		id, reason := app.keyPouchProfile(site, c, links, noPrompt)
		if reason != "" || id != keyPouchProfileID(site, c.RecordID) {
			t.Fatalf("profile %q, reason %q", id, reason)
		}
		return id
	}
	id := open()
	if open() != id {
		t.Fatal("retry changed profile")
	}
	p, err := app.browserMgr.ProfileDAO.GetById(id)
	if err != nil || p.ProfileName != c.Email || p.GroupId == "" || p.UserDataDir != id {
		t.Fatal("incorrect bound profile", p, err)
	}
	group, err := app.browserMgr.GroupDAO.GetById(p.GroupId)
	if err != nil || group.GroupName != c.GroupName {
		t.Fatal("wrong group", group, err)
	}
	var template *BrowserProfile
	rows, _ := app.browserMgr.ProfileDAO.List()
	for _, p := range rows {
		if p.ProfileName == keyPouchTemplate {
			template = p
		}
	}
	if template == nil || template.GroupId != "" || template.UserDataDir == p.UserDataDir {
		t.Fatal("invalid or shared template", template)
	}
	c.RecordID++
	if _, reason := app.keyPouchProfile(site, c, links, noPrompt); reason != "profile_conflict" {
		t.Fatalf("adopted unbound same-name profile: %s", reason)
	}
	c.Email = "Another@example.invalid"
	legacy, err := app.BrowserProfileCreate(BrowserProfileInput{
		GroupId:     "original-group",
		GroupIds:    []string{"original-group", group.GroupId},
		ProfileName: c.Email,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, reason := app.keyPouchProfile(site, c, links, func() bool { return false }); reason != "cancelled" {
		t.Fatal("expected cancelled adoption", reason)
	}
	if id, reason := app.keyPouchProfile(site, c, links, func() bool { return true }); reason != "" || id != legacy.ProfileId {
		t.Fatal("existing local profile not reused", reason)
	}
	links, err = device.LoadProfileLinks()
	if err != nil {
		t.Fatal(err)
	}
	if id, reason := app.keyPouchProfile(site, c, links, noPrompt); reason != "" || id != legacy.ProfileId {
		t.Fatal("lost association after restart", reason)
	}
	c.RecordID++
	if _, reason := app.keyPouchProfile(site, c, links, noPrompt); reason != "profile_conflict" {
		t.Fatal("same legacy profile bound to another record", reason)
	}
	c.Email = "Third@example.invalid"
	if err := app.BrowserProfileDelete(template.ProfileId); err != nil {
		t.Fatal(err)
	}
	if _, reason := app.keyPouchProfile(site, c, links, noPrompt); reason != "template_missing" {
		t.Fatalf("recreated a deleted template: %s", reason)
	}
	c.RecordID = 41
	c.Email = p.ProfileName
	if open() != id {
		t.Fatal("existing profile should work without a template")
	}
	if err := app.BrowserProfileDelete(id); err != nil {
		t.Fatal(err)
	}
	if _, reason := app.keyPouchProfile(site, c, links, noPrompt); reason != "profile_unavailable" {
		t.Fatalf("reused a deleted instance: %s", reason)
	}
}

func TestKeyPouchGPTLoginRequiresAnExistingProfile(t *testing.T) {
	isolateKeyPouchUser(t)
	app, device, claim := keyPouchGroupTestApp(t)
	claim.Action = "login-gpt"
	if _, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: keyPouchTemplate}); err != nil {
		t.Fatal(err)
	}
	profiles := ugCompatCount(t, app, `SELECT count(*) FROM browser_profiles`)
	id, reason := app.keyPouchProfile(keyPouchGroupTestSite, claim, keyPouchGroupTestLinks(t, device), func() bool {
		t.Fatal("offered to associate an unrelated profile")
		return false
	})
	if id != "" || reason != "profile_unavailable" {
		t.Fatalf("login without an existing profile: id=%q reason=%q", id, reason)
	}
	if ugCompatCount(t, app, `SELECT count(*) FROM browser_profiles`) != profiles ||
		ugCompatCount(t, app, `SELECT count(*) FROM browser_groups WHERE group_name=?`, claim.GroupName) != 0 ||
		keyPouchGroupTestLinks(t, device).ProfileID(claim.RecordID) != "" {
		t.Fatal("login without an existing profile changed local profiles, groups or associations")
	}
}

func TestKeyPouchGPTLoginConfirmsAssociationAndKeepsLocalGroups(t *testing.T) {
	isolateKeyPouchUser(t)
	app, device, claim := keyPouchGroupTestApp(t)
	claim.Action = "login-gpt"
	local := ugCompatGroup(t, app, "Personal", "")
	archive := ugCompatGroup(t, app, "Archive", "")
	groups := []string{local.GroupId, archive.GroupId}
	profile, err := app.BrowserProfileCreate(BrowserProfileInput{
		ProfileName: claim.Email, UserDataDir: "existing-data", ProxyId: "__direct__",
		GroupId: local.GroupId, GroupIds: groups,
	})
	if err != nil {
		t.Fatal(err)
	}
	before := ugCompatStoredGroups(t, app, profile.ProfileId, groups...)
	links := keyPouchGroupTestLinks(t, device)
	prompted := 0
	id, reason := app.keyPouchProfile(keyPouchGroupTestSite, claim, links, func() bool {
		prompted++
		return false
	})
	if id != "" || reason != "cancelled" || prompted != 1 ||
		keyPouchGroupTestLinks(t, device).ProfileID(claim.RecordID) != "" {
		t.Fatalf("cancelled association: id=%q reason=%q confirmations=%d", id, reason, prompted)
	}
	id, reason = app.keyPouchProfile(keyPouchGroupTestSite, claim, links, func() bool {
		prompted++
		return true
	})
	if id != profile.ProfileId || reason != "" || prompted != 2 {
		t.Fatalf("confirmed association: id=%q reason=%q confirmations=%d", id, reason, prompted)
	}
	if ugCompatCount(t, app, `SELECT count(*) FROM browser_groups WHERE group_name=?`, claim.GroupName) != 0 {
		t.Fatal("login added the vault group to the local database")
	}
	links = keyPouchGroupTestLinks(t, device)
	if links.ProfileID(claim.RecordID) != profile.ProfileId {
		t.Fatal("confirmed association was not saved")
	}
	claim.GroupName = "Moved in KeyPouch"
	id, reason = app.keyPouchProfile(keyPouchGroupTestSite, claim, links, func() bool {
		t.Fatal("prompted again for the associated profile")
		return false
	})
	if id != profile.ProfileId || reason != "" {
		t.Fatalf("repeat login: id=%q reason=%q", id, reason)
	}
	after := ugCompatStoredGroups(t, app, id, groups...)
	ugCompatMemoryGroups(t, app, id, groups...)
	if after.ProfileName != before.ProfileName || after.GroupId != before.GroupId ||
		after.UserDataDir != before.UserDataDir || after.ProxyId != before.ProxyId ||
		ugCompatCount(t, app, `SELECT count(*) FROM browser_groups WHERE group_name=?`, claim.GroupName) != 0 {
		t.Fatal("login rewrote the existing profile or created a KeyPouch group")
	}
}

func TestKeyPouchGPTLoginRejectsConflictingProfiles(t *testing.T) {
	for _, conflict := range []string{"duplicate name", "different case", "different associated record", "different saved record", "changed name"} {
		t.Run(conflict, func(t *testing.T) {
			isolateKeyPouchUser(t)
			app, device, claim := keyPouchGroupTestApp(t)
			claim.Action = "login-gpt"
			profile, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: claim.Email})
			if err != nil {
				t.Fatal(err)
			}
			originalName := profile.ProfileName
			links := keyPouchGroupTestLinks(t, device)
			switch conflict {
			case "duplicate name":
				_, err = app.BrowserProfileCreate(BrowserProfileInput{ProfileName: claim.Email})
			case "different case":
				claim.Email = strings.ToUpper(claim.Email)
			case "different associated record":
				err = links.Bind(claim.RecordID+1, profile.ProfileId)
			case "different saved record":
				err = app.saveLocalGPTCredential(profile.ProfileId, localGPTCredential{
					Site: keyPouchGroupTestSite, RecordID: claim.RecordID + 1, Email: claim.Email,
				})
			case "changed name":
				err = links.Bind(claim.RecordID, profile.ProfileId)
				claim.Email = "changed@example.invalid"
			}
			if err != nil {
				t.Fatal(err)
			}
			association := links.ProfileID(claim.RecordID)
			id, reason := app.keyPouchProfile(keyPouchGroupTestSite, claim, links, func() bool {
				t.Fatal("offered to associate a conflicting profile")
				return false
			})
			if id != "" || reason != "profile_conflict" {
				t.Fatalf("conflicting login: id=%q reason=%q", id, reason)
			}
			stored := ugCompatStoredGroups(t, app, profile.ProfileId)
			if stored.ProfileName != originalName || keyPouchGroupTestLinks(t, device).ProfileID(claim.RecordID) != association {
				t.Fatal("conflicting login changed the local profile name or association")
			}
		})
	}
}

func TestKeyPouchFocusRequiresARealPageActivation(t *testing.T) {
	activated := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			w.Write([]byte(`[{"type":"service_worker","id":"background"},{"type":"page","id":"visible"}]`))
		case "/json/activate/visible":
			activated = true
		default:
			t.Errorf("unexpected focus target %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	if err := keyPouchFocusTab(context.Background(), port); err != nil || !activated {
		t.Fatal("page wasn't activated", err)
	}
}

func TestKeyPouchOpenCreatesOneWindowForBackgroundChromium(t *testing.T) {
	app, profile, _, _ := keyPouchRemainingGroupFixture(t)
	var windows atomic.Int32
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			if windows.Load() == 0 {
				w.Write([]byte(`[{"type":"service_worker","id":"extension"}]`))
			} else {
				w.Write([]byte(`[{"type":"page","id":"opened"}]`))
			}
		case "/json/activate/opened":
			w.WriteHeader(http.StatusOK)
		case "/json/version":
			_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws" + strings.TrimPrefix(server.URL, "http") + "/devtools/browser/test"})
		case "/devtools/browser/test":
			upgrader := websocket.Upgrader{}
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			var req cdpMessage
			if err := conn.ReadJSON(&req); err != nil || req.Method != "Target.createTarget" || req.Params["newWindow"] != true || req.Params["url"] != "about:blank" {
				t.Error("expected one visible blank window")
				return
			}
			windows.Add(1)
			_ = conn.WriteJSON(map[string]any{"id": req.Id, "result": map[string]string{"targetId": "opened"}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	profile.Running, profile.DebugReady = true, true
	profile.DebugPort = server.Listener.Addr().(*net.TCPAddr).Port
	if runtime.GOOS == "windows" {
		profile.Pid = 1
	}
	for i := 0; i < 2; i++ {
		if reason := app.openKeyPouchWindow(context.Background(), profile.ProfileId, func(int) bool { return windows.Load() > 0 }); reason != "" {
			t.Fatal(reason)
		}
	}
	if windows.Load() != 1 {
		t.Fatalf("opened %d windows", windows.Load())
	}
}

func TestKeyPouchSiteHonorsConfiguredOrigin(t *testing.T) {
	previous := bundledKeyPouchURL
	t.Cleanup(func() { bundledKeyPouchURL = previous })
	bundledKeyPouchURL = ""
	t.Setenv("ANT_KEYPOUCH_URL", "")
	if site := keyPouchFallbackSite(); site != "" {
		t.Fatalf("unconfigured site = %q", site)
	}
	bundledKeyPouchURL = "https://bundle.example.test/"
	if site := keyPouchFallbackSite(); site != "https://bundle.example.test" {
		t.Fatalf("bundled site = %q", site)
	}
	t.Setenv("ANT_KEYPOUCH_URL", " https://device.example.test/ ")
	if site := keyPouchFallbackSite(); site != "https://device.example.test" {
		t.Fatalf("device site = %q", site)
	}
}

func keyPouchRemainingGroupFixture(t *testing.T) (*App, *BrowserProfile, *keypouch.Device, keyPouchOpenClaim) {
	t.Helper()
	isolateKeyPouchUser(t)
	const site = "https://keypouch.example.invalid"
	t.Setenv("ANT_KEYPOUCH_URL", site)
	app, db := startPersistenceTestApp(t)
	app.browserMgr.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
	const primary = "original-group"
	const remaining = "new-database-group"
	claim := keyPouchOpenClaim{Action: "create-open", RecordID: 92, Email: "groups@example.invalid", GroupID: 1, GroupName: primary}
	profile, err := app.BrowserProfileCreate(BrowserProfileInput{
		ProfileName: claim.Email, GroupId: primary, GroupIds: []string{primary, remaining}, ProxyId: "__direct__",
	})
	if err != nil || profile.GroupId != primary || len(profile.GroupIds) != 2 {
		t.Fatalf("initial group memberships: %+v, %v", profile, err)
	}
	device, err := keypouch.OpenDevice(t.TempDir(), "test", site, true)
	if err != nil {
		t.Fatal(err)
	}
	links, err := device.LoadProfileLinks()
	if err != nil {
		t.Fatal(err)
	}
	if id, reason := app.keyPouchProfile(site, claim, links, func() bool { return true }); reason != "" || id != profile.ProfileId {
		t.Fatalf("associate via primary group: id=%q reason=%q", id, reason)
	}
	if err := app.DeleteGroup(primary); err != nil {
		t.Fatal(err)
	}
	stored, err := app.browserMgr.ProfileDAO.GetById(profile.ProfileId)
	if err != nil || stored.GroupId != remaining || len(stored.GroupIds) != 1 || stored.GroupIds[0] != remaining {
		t.Fatalf("persisted remaining group: %+v, %v", stored, err)
	}
	if profile.GroupId != remaining || len(profile.GroupIds) != 1 || profile.GroupIds[0] != remaining {
		t.Fatalf("cached remaining group: %+v", profile)
	}
	claim.GroupID, claim.GroupName = 2, remaining
	return app, profile, device, claim
}

func TestKeyPouchOpenUsesRemainingGroupAfterDeletingPrimary(t *testing.T) {
	app, profile, device, claim := keyPouchRemainingGroupFixture(t)
	var activated atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			w.Write([]byte(`[{"type":"page","id":"open-page"}]`))
		case "/json/activate/open-page":
			activated.Store(true)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	profile.Running, profile.DebugReady = true, true
	profile.DebugPort = server.Listener.Addr().(*net.TCPAddr).Port
	if runtime.GOOS == "windows" {
		profile.Pid = 1
	}
	id, reason := app.keyPouchOpenProfile(context.Background(), app.keyPouchSite(), claim, device)
	if reason != "" {
		t.Fatal(reason)
	}
	reason = app.openKeyPouchWindow(context.Background(), id, func(int) bool {
		activated.Store(true)
		return true
	})
	if reason != "" || id != profile.ProfileId || !activated.Load() {
		t.Fatalf("open via remaining group: id=%q reason=%q activated=%t", id, reason, activated.Load())
	}
}
