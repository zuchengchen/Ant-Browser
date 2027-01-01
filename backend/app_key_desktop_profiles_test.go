package backend

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/keypouch"
)

type testDesktopProfileStore struct {
	rec     desktopProfileRecord
	links   map[int64]string
	bindErr error
	binds   int
}

func (s *testDesktopProfileStore) desktopLinks() (map[int64]string, error) {
	return s.links, nil
}

func (s *testDesktopProfileStore) desktopProfile(id int64) (desktopProfileRecord, error) {
	if id != s.rec.ID {
		return desktopProfileRecord{}, errors.New("missing")
	}
	return s.rec, nil
}

func (s *testDesktopProfileStore) desktopBind(id int64, uid, profileID string) error {
	if s.bindErr != nil {
		return s.bindErr
	}
	if id != s.rec.ID || uid != s.rec.UID || s.links[id] != "" {
		return errors.New("incorrect or repeated binding")
	}
	s.links[id] = profileID
	s.binds++
	return nil
}

func desktopProfileFixture(t *testing.T) (*App, *testDesktopProfileStore) {
	t.Helper()
	isolateKeyPouchUser(t)
	t.Setenv("ANT_KEYPOUCH_URL", keyPouchGroupTestSite)
	return ugCompatApp(t), &testDesktopProfileStore{
		rec: desktopProfileRecord{ID: 8743123440775123, UID: "synthetic-offline-uid", Site: keyPouchGroupTestSite,
			Email: "desktop@example.invalid", GroupID: 14, GroupName: "First",
			Password: "synthetic", TOTPSecret: "SYNTHETIC", RawInfo: "synthetic raw",
			OutlookEmail: "desktop-outlook@example.invalid", OutlookPassword: "synthetic outlook",
			EmailCodeURL: "https://mail.example.invalid/"},
		links: map[int64]string{},
	}
}

func TestKeyDesktopOfflineProfiles(t *testing.T) {
	a, s := desktopProfileFixture(t)
	r := &s.rec
	do := func(action desktopProfileAction) error { return a.applyDesktopProfile(s, r.ID, action, nil) }
	if err := do(desktopRefresh); err != nil || ugCompatCount(t, a, "SELECT count(*) FROM browser_profiles") != 0 {
		t.Fatal("refresh created an unbound profile", err)
	}
	s.bindErr = errors.New("simulated disk failure")
	if err := do(desktopCreate); !errors.Is(err, s.bindErr) {
		t.Fatal("missing local binding failure", err)
	}
	want := keyPouchProfileID(r.Site, r.ID)
	if g, err := a.readLocalGPTCredential(want); err != nil || g != nil {
		t.Fatal("credentials stored before association")
	}
	s.bindErr = nil
	for i := 0; i < 2; i++ {
		if err := do(desktopCreate); err != nil {
			t.Fatal(err)
		}
	}
	if s.binds != 1 || s.links[r.ID] != want || ugCompatCount(t, a, "SELECT count(*) FROM browser_profiles") != 2 {
		t.Fatal("retry did not reuse the single copy and template")
	}
	if _, err := a.keyPouchDevice(r.Site, false); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("offline creation paired this machine")
	}
	first := ugCompatFindGroup(t, a, r.GroupName, "").GroupId
	before := ugCompatStoredGroups(t, a, want, first)
	local := ugCompatGroup(t, a, "Local", "")
	if err := a.BrowserProfileChangeGroups([]string{want}, []string{local.GroupId}, "add"); err != nil {
		t.Fatal(err)
	}
	r.Email, r.GroupID, r.GroupName = "moved@example.invalid", 15, "Second"
	if err := do(desktopRefresh); err != nil {
		t.Fatal(err)
	}
	second := ugCompatFindGroup(t, a, r.GroupName, "").GroupId
	after := ugCompatStoredGroups(t, a, want, first, local.GroupId, second)
	if after.ProfileName != r.Email || after.UserDataDir != before.UserDataDir || after.GroupId != first || after.Running {
		t.Fatal("refresh changed directory, primary group or runtime")
	}
	g, err := a.readLocalGPTCredential(want)
	if err != nil || g == nil || g.RecordID != r.ID || g.Email != r.Email || g.Password != r.Password || g.TOTPSecret != r.TOTPSecret || g.RawInfo != r.RawInfo {
		t.Fatal("renamed GPT credential does not match")
	}
	ol, err := keypouch.ReadLocalOutlookCredential(a.appRoot, want)
	if err != nil || ol == nil || ol.RecordEmail != r.Email || ol.Email != r.OutlookEmail || ol.Password != r.OutlookPassword || ol.EmailCodeURL != r.EmailCodeURL {
		t.Fatal("renamed Outlook credential does not match")
	}
	r.Deleted = true
	if err := do(desktopRefresh); err != nil || a.browserMgr.Profiles[want] == nil || do(desktopOpen) == nil {
		t.Fatal("deleted account affected local instance or could be opened", err)
	}
	r.Deleted = false
	if err := a.BrowserProfileDelete(want); err != nil {
		t.Fatal(err)
	}
	for _, op := range []desktopProfileAction{desktopRefresh, desktopCreate} {
		if err := do(op); !errors.Is(err, errDesktopProfileMissing) || r.Deleted || a.browserMgr.Profiles[want] != nil {
			t.Fatal("profile was silently recreated or record deleted", err)
		}
	}
	if _, err := a.BrowserProfileRestore(want); err != nil {
		t.Fatal(err)
	}
	if err := do(desktopCreate); err != nil || s.binds != 1 || s.links[r.ID] != want {
		t.Fatal("recovered profile did not reuse binding", err)
	}
}

func assertDesktopSyncConflict(t *testing.T, id int64, err error) {
	t.Helper()
	if err == nil || errors.Is(err, errDesktopProfileConflict) ||
		!strings.Contains(err.Error(), fmt.Sprintf("账号 #%d", id)) ||
		!strings.Contains(err.Error(), "同步冲突") || !strings.Contains(err.Error(), "同步中心 → 冲突处理") {
		t.Fatalf("expected sync conflict with account number and resolution path, got %v", err)
	}
}

func TestKeyDesktopSyncConflictMessage(t *testing.T) {
	a, s := desktopProfileFixture(t)
	s.rec.Conflict, s.rec.SyncConflict = true, true
	for _, action := range []desktopProfileAction{desktopOpen, desktopCreate} {
		assertDesktopSyncConflict(t, s.rec.ID, a.applyDesktopProfile(s, s.rec.ID, action, nil))
	}
	_, err := a.readDesktopRefund(s, s.rec.ID)
	assertDesktopSyncConflict(t, s.rec.ID, err)
	if s.binds != 0 || ugCompatCount(t, a, "SELECT count(*) FROM browser_profiles") != 0 {
		t.Fatal("sync conflict allowed profile creation or binding")
	}
}

func TestKeyDesktopQueuedOpen(t *testing.T) {
	for _, mode := range []string{"stop", "account", "sync", "binding", "name", "directory"} {
		t.Run(mode, func(t *testing.T) {
			a, s := desktopProfileFixture(t)
			a.setInstanceLaunchLimit(1)
			release, _ := a.acquireInstanceLaunchSlot("already-running")
			defer release()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan error, 1)
			go func() {
				done <- a.applyDesktopProfileContext(ctx, s, s.rec.ID, desktopOpen, nil)
			}()
			gate := a.launchGate()
			deadline := time.Now().Add(5 * time.Second)
			for {
				gate.mu.Lock()
				waiting := gate.waiting
				gate.mu.Unlock()
				if waiting == 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("desktop open did not respect the running-instance limit")
				}
				time.Sleep(5 * time.Millisecond)
			}
			if !a.keyPouchActionMu.TryLock() {
				t.Fatal("queue held the site and binding lock")
			}
			a.keyPouchActionMu.Unlock()
			profileID := s.links[s.rec.ID]
			if profileID == "" || s.binds != 1 {
				t.Fatal("missing automatic creation and binding")
			}
			want := errDesktopProfileChanged
			switch mode {
			case "stop":
				cancel()
				want = errDesktopBatchStopped
			case "account":
				s.rec.UID = "changed-while-queued"
			case "sync":
				s.rec.Conflict, s.rec.SyncConflict = true, true
			case "binding":
				s.links[s.rec.ID] = "another-instance"
				want = errDesktopProfileConflict
			case "name", "directory":
				a.browserMgr.Mutex.Lock()
				p := a.browserMgr.Profiles[profileID]
				if mode == "name" {
					p.ProfileName = "another@example.invalid"
				} else {
					p.UserDataDir = "another-directory"
				}
				a.browserMgr.Mutex.Unlock()
			}
			if mode != "stop" {
				release()
			}
			select {
			case err := <-done:
				if mode == "sync" {
					assertDesktopSyncConflict(t, s.rec.ID, err)
				} else if !errors.Is(err, want) {
					t.Fatalf("queued open returned %v, want %v", err, want)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("queued open did not return")
			}
			gate.mu.Lock()
			defer gate.mu.Unlock()
			if gate.waiting != 0 || gate.admitted[profileID] != nil || (mode == "stop") != (gate.admitted["already-running"] != nil) {
				t.Fatal("wrong admission after aborted open")
			}
		})
	}
}

func TestKeyDesktopProfileAdoption(t *testing.T) {
	a, s := desktopProfileFixture(t)
	r := &s.rec
	p, err := a.BrowserProfileCreate(BrowserProfileInput{ProfileName: r.Email, UserDataDir: "original", Keywords: []string{"keep"}})
	if err != nil {
		t.Fatal(err)
	}
	confirmations := 0
	for _, decision := range []string{"no", "changed", "sync", "yes"} {
		email := r.Email
		err = a.applyDesktopProfile(s, r.ID, desktopCreate, func(_ context.Context, c keyPouchOpenClaim) bool {
			confirmations++
			if c.Email != email {
				t.Fatal("confirmation subject changed")
			}
			if decision == "changed" {
				r.Email = "different@example.invalid"
			} else if decision == "sync" {
				r.Conflict, r.SyncConflict = true, true
			}
			return decision != "no"
		})
		r.Email = email
		if decision == "sync" {
			assertDesktopSyncConflict(t, r.ID, err)
			r.Conflict, r.SyncConflict = false, false
		}
		if decision != "yes" {
			if err == nil || s.binds != 0 {
				t.Fatal("adopted without current consent")
			}
			ugCompatStoredGroups(t, a, p.ProfileId)
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if confirmations != 4 || s.links[r.ID] != p.ProfileId {
		t.Fatal("wrong confirmation count or association")
	}
	native, err := keypouch.DesktopLinks(a.appRoot, r.Site)
	if err != nil || native.ProfileID(r.ID) != p.ProfileId {
		t.Fatal("legacy opens cannot reuse desktop adoption")
	}
	group := ugCompatFindGroup(t, a, r.GroupName, "")
	got := ugCompatStoredGroups(t, a, p.ProfileId, group.GroupId)
	if got.UserDataDir != "original" || !slices.Equal(got.Keywords, []string{"keep"}) {
		t.Fatal("lost existing profile configuration")
	}
	if err := a.applyDesktopProfile(s, r.ID, desktopCreate, nil); err != nil {
		t.Fatal(err)
	}
}

func TestKeyDesktopProtectsPendingSecretsAndConflicts(t *testing.T) {
	a, s := desktopProfileFixture(t)
	r := &s.rec
	if err := a.applyDesktopProfile(s, r.ID, desktopCreate, nil); err != nil {
		t.Fatal(err)
	}
	id := s.links[r.ID]
	g, err := a.readLocalGPTCredential(id)
	if err != nil || g == nil {
		t.Fatal("missing credential")
	}
	g.Password, g.TOTPSecret, g.LoginSecretsPending = "new secret", "NEW", true
	g.LoginBinding = strings.Repeat("b", 32) + "." + strings.Repeat("a", 43)
	if err := a.saveLocalGPTCredential(id, *g); err != nil {
		t.Fatal(err)
	}
	run := func() error { return a.applyDesktopProfile(s, r.ID, desktopRefresh, nil) }
	if err := run(); err != nil {
		t.Fatal(err)
	}
	g.LoginBinding = "" // Refresh drops obsolete website receipt bindings.
	original := *r
	r.Email, r.GroupName = "renamed@example.invalid", "do not append"
	if err := run(); err == nil {
		t.Fatal("renamed while password was still pending")
	}
	if got, err := a.readLocalGPTCredential(id); err != nil || got == nil || *got != *g {
		t.Fatal("lost pending login secrets or retained the legacy website binding")
	}
	if a.browserMgr.Profiles[id].ProfileName != original.Email || ugCompatCount(t, a, "SELECT count(*) FROM browser_groups WHERE group_name=?", r.GroupName) != 0 {
		t.Fatal("renamed or changed membership on conflict")
	}
	*r = original
	r.Conflict = true
	if !errors.Is(run(), errDesktopProfileConflict) {
		t.Fatal("ignored record UID conflict")
	}
	*r = original
	r.Site = "https://other.example.invalid"
	if !errors.Is(run(), errDesktopProfileChanged) {
		t.Fatal("ignored foreign site")
	}
	*r = original
	s.links[r.ID] = "unrelated"
	if !errors.Is(run(), errDesktopProfileConflict) {
		t.Fatal("accepted an arbitrary synced profile ID")
	}
	s.links[r.ID] = id
	s.links[r.ID+1] = id
	if !errors.Is(run(), errDesktopProfileConflict) {
		t.Fatal("accepted multiple account bindings to a single instance")
	}
}

func TestKeyDesktopRefusesOtherCredential(t *testing.T) {
	a, s := desktopProfileFixture(t)
	r := s.rec
	p, err := a.BrowserProfileCreate(BrowserProfileInput{ProfileName: r.Email})
	if err != nil {
		t.Fatal(err)
	}
	foreign := localGPTCredential{Site: r.Site, RecordID: r.ID + 1, Email: r.Email, Password: "another"}
	if err := a.saveLocalGPTCredential(p.ProfileId, foreign); err != nil {
		t.Fatal(err)
	}
	err = a.applyDesktopProfile(s, r.ID, desktopCreate, func(context.Context, keyPouchOpenClaim) bool {
		t.Fatal("should not offer a profile bound to another account")
		return true
	})
	got, readErr := a.readLocalGPTCredential(p.ProfileId)
	if !errors.Is(err, errDesktopProfileConflict) || s.binds != 0 || readErr != nil || got == nil || *got != foreign {
		t.Fatal("failed to protect foreign credential")
	}
}

func TestKeyDesktopWarmOpenRetriesGPTAfterDebugReady(t *testing.T) {
	a, s := desktopProfileFixture(t)
	ctx := context.Background()
	var launch desktopLaunch
	if err := a.prepareDesktopProfile(ctx, s, s.rec.ID, desktopOpen, nil, &launch); err != nil {
		t.Fatal(err)
	}
	debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_, _ = w.Write([]byte("[]"))
	}))
	defer debug.Close()
	p := a.browserMgr.Profiles[launch.profileID]
	p.Running, p.DebugPort = true, debug.Listener.Addr().(*net.TCPAddr).Port
	const existing = "其他启动提示"
	p.RuntimeWarning = existing
	if reused, err := a.startDesktopProfile(ctx, s, launch, browserWorkspace{}); err != nil || reused.DebugPort != 0 || p.RuntimeWarning != existing {
		t.Fatal("pending browser should leave credential delivery to the readiness path", err, reused, p.RuntimeWarning)
	}

	p.DebugReady = true
	// The fixture has no installed built-in: opening the live browser should
	// succeed and surface the failed GPT repair as a single runtime warning.
	for i := 0; i < 2; i++ {
		before := p.RuntimeWarning
		reused, err := a.startDesktopProfile(ctx, s, launch, browserWorkspace{})
		if err != nil || reused.DebugPort != p.DebugPort || p.RuntimeWarning != before {
			t.Fatal("expected a successful reuse before repairing GPT", err, reused, p.RuntimeWarning)
		}
		replaced := reused
		replaced.PID++
		a.republishDesktopGPT(ctx, s, launch, replaced)
		if p.RuntimeWarning != before {
			t.Fatal("credential repair touched a different runtime")
		}
		a.republishDesktopGPT(ctx, s, launch, reused)
		if want := joinBrowserStartWarnings(existing, gptSessionStartupWarning); p.RuntimeWarning != want {
			t.Fatalf("warm open warning = %q, want %q", p.RuntimeWarning, want)
		}
	}
}

func TestKeyDesktopRuntimeAndLocalActions(t *testing.T) {
	a, s := desktopProfileFixture(t)
	if err := a.applyDesktopProfile(s, s.rec.ID, desktopCreate, nil); err != nil {
		t.Fatal(err)
	}
	var activated atomic.Int32
	debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/json/activate/open" {
			activated.Add(1)
			return
		}
		if req.URL.Path != "/json/list" {
			http.NotFound(w, req)
			return
		}
		_, _ = w.Write([]byte(`[{"type":"page","id":"open"}]`))
	}))
	defer debug.Close()
	p := a.browserMgr.Profiles[s.links[s.rec.ID]]
	p.Running, p.DebugPort = true, debug.Listener.Addr().(*net.TCPAddr).Port
	// On Windows this branch requires a real HWND rather than CDP focus.
	if runtime.GOOS != "windows" {
		if err := a.applyDesktopProfile(s, s.rec.ID, desktopOpen, nil); err != nil || activated.Load() != 1 || s.binds != 1 {
			t.Fatal("open did not focus the existing window exactly once", err)
		}
	}
	s.links[23] = "missing"
	if ids, err := a.desktopRunning(s.links); err != nil || !slices.Equal(ids, []int64{s.rec.ID}) {
		t.Fatal("wrong active records", err, ids)
	}
	if err := a.KeyDesktopLink("https://example.invalid/"); err == nil {
		t.Fatal("accepted a non-KeyPouch link")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "saved.csv")
	if err := os.WriteFile(path, []byte("old"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := saveDesktopExport(path, "new"); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "new" {
		t.Fatal("incorrect export")
	}
	if runtime.GOOS != "windows" {
		if stat, err := os.Stat(path); err != nil || stat.Mode().Perm() != 0600 {
			t.Fatal("insecure export mode")
		}
		alias := filepath.Join(dir, "alias.csv")
		if err := os.Symlink(path, alias); err != nil {
			t.Fatal(err)
		}
		if err := saveDesktopExport(alias, "overwrite"); err == nil {
			t.Fatal("followed a symlink")
		}
	}
}
