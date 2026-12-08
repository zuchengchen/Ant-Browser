package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"ant-chrome/backend/internal/keypouch"
)

const keyPouchGPTTestPrefix = "/api/ant/device/instance-opens/"

func keyPouchGPTLoginTestSite(t *testing.T, app *App, serve http.HandlerFunc) *keypouch.Device {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Error("expected POST")
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path == "/api/gpt-plugin/local-login-attempt" {
			if r.Header.Get("X-Ant-Signature") != "" {
				t.Error("login attempt used the signed device route")
				http.Error(w, "signed", http.StatusUnauthorized)
				return
			}
			serve(w, r)
			return
		}
		if r.Header.Get("X-Ant-Signature") == "" {
			t.Error("missing signed device request")
			http.Error(w, "missing signature", http.StatusUnauthorized)
			return
		}
		serve(w, r)
	}))
	t.Cleanup(server.Close)
	t.Setenv("ANT_KEYPOUCH_URL", server.URL)
	device, err := app.keyPouchDevice(server.URL, true)
	if err != nil {
		t.Fatal(err)
	}
	return device
}

func TestKeyPouchGPTLoginUsesTheSameConfiguredInstanceForDifferentRecords(t *testing.T) {
	isolateKeyPouchUser(t)
	app := ugCompatApp(t)
	group := ugCompatGroup(t, app, "Local group", "")
	profile, err := app.BrowserProfileCreate(BrowserProfileInput{
		ProfileName: "installed-target@example.test", UserDataDir: t.TempDir(),
		ProxyId: "__direct__", GroupId: group.GroupId,
	})
	if err != nil {
		t.Fatal(err)
	}
	id := profile.ProfileId
	before := ugCompatStoredGroups(t, app, id, group.GroupId)
	if err := app.SaveKeyPouchGPTLoginProfile(id); err != nil {
		t.Fatal(err)
	}
	saved := localGPTCredential{RecordID: 9, Site: "https://saved.example.test", Email: "saved@example.test", Password: "old fixture"}
	if err := app.saveLocalGPTCredential(id, saved); err != nil {
		t.Fatal(err)
	}
	claims := map[string]keyPouchOpenClaim{
		strings.Repeat("a", 32): {Action: "login-gpt", RecordID: 41, Email: "first@example.test", GroupID: 3, GroupName: "Vault group", CredentialSync: true, LoginReporting: true},
		strings.Repeat("b", 32): {Action: "login-gpt", RecordID: 42, Email: "second@example.test", GroupID: 3, GroupName: "Vault group", CredentialSync: true, LoginReporting: true},
	}
	matched := make(map[int64]string)
	for _, claim := range claims {
		match, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: claim.Email})
		if err != nil {
			t.Fatal(err)
		}
		matched[claim.RecordID] = match.ProfileId
	}
	m := app.browserMgr
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	probe := testRetainedGPTDebug(t, m.ResolveUserDataDir(profile), app.resolveAppPath(filepath.Join("data", keyPouchExtensionDirectory)))
	profile.Running, profile.DebugReady, profile.DebugPort = true, true, probe.port
	if runtime.GOOS == "windows" {
		profile.Pid = 1
	}
	requests := make(chan string, 16)
	attempts := make(chan string, 8)
	device := keyPouchGPTLoginTestSite(t, app, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/gpt-plugin/local-login-attempt" {
			var req struct {
				Binding string `json:"binding"`
			}
			if json.NewDecoder(r.Body).Decode(&req) != nil || r.Header.Get("X-Ant-Signature") != "" {
				http.Error(w, "wrong attempt", http.StatusBadRequest)
				return
			}
			attempts <- req.Binding
			_ = json.NewEncoder(w).Encode(map[string]string{"attempt": strings.Repeat("d", 32)})
			return
		}
		ticket, operation, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, keyPouchGPTTestPrefix), "/")
		claim, ok := claims[ticket]
		if !ok {
			t.Error("action requested an unrelated ticket")
			http.NotFound(w, r)
			return
		}
		requests <- operation
		body := json.NewDecoder(r.Body)
		out := json.NewEncoder(w)
		switch operation {
		case "claim":
			_ = out.Encode(claim)
		case "credentials":
			var req struct {
				ProfileID      string `json:"profile_id"`
				RecordID       int64  `json:"record_id"`
				Email          string `json:"email"`
				LoginReporting bool   `json:"login_reporting"`
			}
			if body.Decode(&req) != nil || req.ProfileID != id || req.RecordID != claim.RecordID || req.Email != claim.Email || !req.LoginReporting {
				t.Error("credentials were requested for the wrong instance or record")
				http.Error(w, "wrong identity", http.StatusConflict)
				return
			}
			_ = out.Encode(map[string]any{"record_id": claim.RecordID, "email": claim.Email, "password": "fixture", "totp_secret": "", "login_binding": ticket + "." + strings.Repeat("c", 43)})
		case "complete", "login-status":
			var req struct {
				ProfileID        string `json:"profile_id"`
				Opened           bool   `json:"opened"`
				CredentialStatus string `json:"credential_status"`
				Started          bool   `json:"started"`
			}
			if body.Decode(&req) != nil || req.ProfileID != id ||
				operation == "complete" && (!req.Opened || req.CredentialStatus != "synced") || operation == "login-status" && !req.Started {
				t.Error("unexpected fixed-instance receipt")
				http.Error(w, "wrong receipt", http.StatusConflict)
			}
		default:
			t.Errorf("unexpected login operation %q", operation)
			http.NotFound(w, r)
		}
	})
	links := keyPouchGroupTestLinks(t, device)
	const existingBindingRecord = 41
	if err := links.Bind(existingBindingRecord, matched[existingBindingRecord]); err != nil {
		t.Fatal(err)
	}
	for ticket, claim := range claims {
		if err := app.handleKeyPouchAction(context.Background(), "login-gpt", ticket, func(int) bool { return true }); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"claim", "credentials", "complete", "login-status"} {
			select {
			case got := <-requests:
				if got != want {
					t.Fatalf("login request = %q, want %q", got, want)
				}
			default:
				t.Fatalf("missing %q request", want)
			}
		}
		select {
		case binding := <-attempts:
			if binding != ticket+"."+strings.Repeat("c", 43) {
				t.Fatal("login attempt used a different binding")
			}
		default:
			t.Fatal("desktop did not claim the login receipt")
		}
		select {
		case received := <-probe.requested:
			if received.ticket != ticket || received.record != claim.RecordID || received.email != claim.Email || received.attempt != strings.Repeat("d", 32) {
				t.Fatal("extension received a different login account")
			}
		default:
			t.Fatal("the configured instance did not receive the request")
		}
	}
	stored := ugCompatStoredGroups(t, app, id, group.GroupId)
	if stored.ProfileName != before.ProfileName || stored.UserDataDir != before.UserDataDir || stored.ProxyId != before.ProxyId ||
		ugCompatCount(t, app, `SELECT count(*) FROM browser_profiles`) != 3 || ugCompatCount(t, app, `SELECT count(*) FROM browser_groups`) != 1 {
		t.Fatal("login changed the target instance or its groups")
	}
	links = keyPouchGroupTestLinks(t, device)
	if links.ProfileID(existingBindingRecord) != matched[existingBindingRecord] || links.ProfileID(42) != "" {
		t.Fatal("login changed KeyPouch associations")
	}
	credential, err := app.readLocalGPTCredential(id)
	if err != nil || credential == nil || *credential != saved || probe.writes.Load() != 0 || !probe.hasSession.Load() {
		t.Fatal("login changed the previously saved account")
	}
}

func TestKeyPouchGPTLoginStartsWhenProfileDidNotSelectTheExtension(t *testing.T) {
	isolateKeyPouchUser(t)
	app := ugCompatApp(t)
	profile, err := app.BrowserProfileCreate(BrowserProfileInput{
		ProfileName: "login-target@example.test", UserDataDir: t.TempDir(),
		ProxyId: "__direct__",
	})
	if err != nil {
		t.Fatal(err)
	}
	id := profile.ProfileId
	if err := app.SaveKeyPouchGPTLoginProfile(id); err != nil {
		t.Fatal(err)
	}
	m := app.browserMgr
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ExtensionDAO.SetProfileSettings(id, nil, true); err != nil {
		t.Fatal(err)
	}
	if paths := m.ProfileExtensionLoadPaths(profile); len(paths) != 0 {
		t.Fatalf("profile load paths = %v, want none", paths)
	}
	ext := app.resolveAppPath(filepath.Join("data", keyPouchExtensionDirectory))
	probe := testRetainedGPTDebug(t, m.ResolveUserDataDir(profile), ext)
	profile.Running, profile.DebugReady, profile.DebugPort = true, true, probe.port
	if runtime.GOOS == "windows" {
		profile.Pid = 1
	}
	ticket := strings.Repeat("a", 32)
	claim := keyPouchOpenClaim{Action: "login-gpt", RecordID: 41, Email: "first@example.test", GroupID: 3, GroupName: "Vault group", CredentialSync: true, LoginReporting: true}
	started := make(chan bool, 1)
	keyPouchGPTLoginTestSite(t, app, func(w http.ResponseWriter, r *http.Request) {
		out := json.NewEncoder(w)
		switch r.URL.Path {
		case "/api/gpt-plugin/local-login-attempt":
			_ = out.Encode(map[string]string{"attempt": strings.Repeat("d", 32)})
		case keyPouchGPTTestPrefix + ticket + "/claim":
			_ = out.Encode(claim)
		case keyPouchGPTTestPrefix + ticket + "/credentials":
			_ = out.Encode(map[string]any{"record_id": claim.RecordID, "email": claim.Email, "password": "fixture", "totp_secret": "", "login_binding": ticket + "." + strings.Repeat("c", 43)})
		case keyPouchGPTTestPrefix + ticket + "/complete":
		case keyPouchGPTTestPrefix + ticket + "/login-status":
			var req struct {
				Started bool `json:"started"`
			}
			if json.NewDecoder(r.Body).Decode(&req) != nil {
				t.Error("invalid login-status")
			}
			started <- req.Started
		default:
			t.Errorf("unexpected login operation %q", r.URL.Path)
			http.NotFound(w, r)
		}
	})
	if err := app.handleKeyPouchAction(context.Background(), "login-gpt", ticket, func(int) bool { return true }); err != nil {
		t.Fatal(err)
	}
	select {
	case ok := <-started:
		if !ok {
			t.Fatal("login did not start on an instance that omitted the toolbar extension")
		}
	default:
		t.Fatal("missing login-status receipt")
	}
	select {
	case received := <-probe.requested:
		if received.email != claim.Email || received.attempt != strings.Repeat("d", 32) {
			t.Fatal("extension received a different login account")
		}
	default:
		t.Fatal("the configured instance did not receive the request")
	}
}

func TestKeyPouchGPTLoginRejectsUnavailableTargetBeforeFetchingCredentials(t *testing.T) {
	for _, state := range []string{"unset", "trashed", "missing", "invalid", "shared directory"} {
		t.Run(state, func(t *testing.T) {
			isolateKeyPouchUser(t)
			app := ugCompatApp(t)
			claim := keyPouchOpenClaim{
				Action: "login-gpt", RecordID: 41, Email: "matching@example.test", GroupID: 3, GroupName: "Vault group",
				CredentialSync: true, LoginReporting: true,
			}
			target, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: "target@example.test"})
			if err != nil {
				t.Fatal(err)
			}
			other := BrowserProfileInput{ProfileName: claim.Email}
			if state == "shared directory" {
				other.UserDataDir = target.UserDataDir
			}
			if _, err := app.BrowserProfileCreate(other); err != nil {
				t.Fatal(err)
			}
			if state != "unset" {
				if err := app.SaveKeyPouchGPTLoginProfile(target.ProfileId); err != nil {
					t.Fatal(err)
				}
			}
			switch state {
			case "trashed":
				err = app.BrowserProfileDelete(target.ProfileId)
			case "missing":
				err = app.browserMgr.ProfileDAO.Delete(target.ProfileId)
			case "invalid":
				path, err := app.keyPouchGPTLoginProfilePath()
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte("invalid/id"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			ticket := strings.Repeat("a", 32)
			failures := make(chan string, 1)
			keyPouchGPTLoginTestSite(t, app, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case keyPouchGPTTestPrefix + ticket + "/claim":
					_ = json.NewEncoder(w).Encode(claim)
				case keyPouchGPTTestPrefix + ticket + "/fail":
					var req map[string]string
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						t.Error(err)
					}
					failures <- req["reason"]
				default:
					t.Errorf("unavailable target requested %q", r.URL.Path)
					http.NotFound(w, r)
				}
			})
			if err := app.handleKeyPouchAction(context.Background(), "login-gpt", ticket, nil); err != nil {
				t.Fatal(err)
			}
			select {
			case reason := <-failures:
				if reason != "profile_unavailable" {
					t.Fatalf("failure reason = %q, want profile_unavailable", reason)
				}
			default:
				t.Fatal("no failure receipt reported for unavailable target")
			}
		})
	}
}
