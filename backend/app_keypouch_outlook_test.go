package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
	"github.com/gorilla/websocket"
)

func outlookAutoNextTestPath(t *testing.T) string {
	t.Helper()
	dir, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	dir = filepath.Join(dir, "ant-browser")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "outlook-auto-next-email")
}

func TestLocalOutlookAutoNextEmail(t *testing.T) {
	isolateKeyPouchUser(t)
	path := outlookAutoNextTestPath(t)
	if localOutlookAutoNextEmail() != "" {
		t.Fatal("an absent preference enabled automatic Next")
	}
	const email = "owner@example.test"
	for _, tc := range []struct{ name, content, want string }{
		{"single line", email, email},
		{"Windows line ending", email + "\r\n", email},
		{"empty", "", ""},
		{"malformed", "invalid-email", ""},
		{"display name", "Owner <" + email + ">", ""},
		{"multiple lines", email + "\n" + email + "\n", ""},
		{"oversized", email + "\n" + strings.Repeat(" ", 1024), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.content), 0600); err != nil {
				t.Fatal(err)
			}
			if got := localOutlookAutoNextEmail(); got != tc.want {
				t.Fatalf("local preference = %q, want %q", got, tc.want)
			}
		})
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if localOutlookAutoNextEmail() != "" {
		t.Fatal("a directory in place of a preference file enabled automatic Next")
	}
}

func TestKeyPouchOutlookRenameRollback(t *testing.T) {
	isolateKeyPouchUser(t)
	app, db := startPersistenceTestApp(t)
	m := app.browserMgr
	m.ExtensionDAO = browser.NewSQLiteExtensionDAO(db.GetConn())
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	old := outlookSnapshotFixture()
	p := m.Profiles["target"]
	p.ProfileName = old.RecordEmail
	profileDir := m.ResolveUserDataDir(p)
	if err := os.MkdirAll(profileDir, 0700); err != nil {
		t.Fatal(err)
	}
	extension := app.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
	probe := testRetainedCredentialDebug(t, profileDir, extension, browser.OutlookLoginExtensionID)
	p.Running, p.DebugPort = true, probe.port
	ctx := context.Background()
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, p.ProfileId, old); err != nil {
		t.Fatal(err)
	}
	if err := app.publishOutlookCredentialLocked(ctx, p, []string{extension}, &old); err != nil {
		t.Fatal(err)
	}
	next := keyPouchOpenClaim{RecordID: old.RecordID, Email: "renamed@example.test"}
	probe.loseClearReply.Store(true)
	if _, err := app.retireRenamedKeyPouchCredentialLocked(ctx, p, old.Site, next); !errors.Is(err, errOutlookSession) || !probe.hasSession.Load() {
		t.Fatal("a lost reply during a rename must restore the original staged credential")
	}
	restore, err := app.retireRenamedKeyPouchCredentialLocked(ctx, p, old.Site, next)
	if err != nil || restore == nil || probe.hasSession.Load() {
		t.Fatal("rename did not retire the live Outlook credential")
	}
	if stored, err := keypouch.ReadLocalOutlookCredential(app.appRoot, p.ProfileId); err != nil || stored != nil {
		t.Fatal("rename did not retire the saved Outlook credential")
	}
	if err := restore(); err != nil || !probe.hasSession.Load() {
		t.Fatal("rollback of the database rename did not restore the live credential")
	}
	saved, err := keypouch.ReadLocalOutlookCredential(app.appRoot, p.ProfileId)
	if err != nil || saved == nil || *saved != old {
		t.Fatal("rollback did not restore the correct Outlook vault snapshot")
	}
}

func TestKeyPouchOpenOnlyOpensInstance(t *testing.T) {
	const ticket = "test-ticket"
	const recordID = 42
	for _, tc := range []struct {
		name  string
		field string
		value bool
	}{
		{name: "completed ticket replay"},
		{name: "older server asks to open Outlook", field: "open_outlook", value: true},
		{name: "current server with no mailbox", field: "outlook_credential_sync", value: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateKeyPouchUser(t)
			app, db := startPersistenceTestApp(t)
			app.browserMgr.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
			profile := app.browserMgr.Profiles["target"]
			profile.ProfileName = "record@example.invalid"
			profile.CoreId = "missing-test-core"
			if err := app.browserMgr.ProfileDAO.Upsert(profile); err != nil {
				t.Fatal(err)
			}

			debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/json/list":
					_, _ = w.Write([]byte(`[{"type":"page","id":"existing-tab"}]`))
				case "/json/activate/existing-tab":
					w.WriteHeader(http.StatusOK)
				case "/json/version":
					_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws://" + r.Host + "/devtools/browser/test"})
				case "/devtools/browser/test":
					t.Error("created a browser target during an instance-only open")
					http.Error(w, "unexpected browser command", http.StatusBadRequest)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(debug.Close)
			profile.Running, profile.DebugReady = true, true
			profile.DebugPort = debug.Listener.Addr().(*net.TCPAddr).Port
			if runtime.GOOS == "windows" {
				profile.Pid = 1
			}

			claim := map[string]any{
				"action": "create-open", "record_id": recordID, "email": profile.ProfileName,
				"group_id": 1, "group_name": "original-group",
			}
			if tc.field != "" {
				claim[tc.field] = tc.value
			}
			type report struct {
				ProfileID string `json:"profile_id"`
				Opened    bool   `json:"opened"`
				Reason    string `json:"reason"`
			}
			reports := make(chan report, 2)
			const path = "/api/ant/device/instance-opens/" + ticket + "/"
			site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.Header.Get("X-Ant-Signature") == "" {
					t.Error("expected a signed device request")
					http.Error(w, "missing device signature", http.StatusUnauthorized)
					return
				}
				switch r.URL.Path {
				case path + "claim":
					_ = json.NewEncoder(w).Encode(claim)
				case path + "complete", path + "fail":
					var got report
					if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
						t.Error(err)
					}
					if got.Opened != (r.URL.Path == path+"complete") {
						t.Errorf("incorrect report: %s, %+v", r.URL.Path, got)
					}
					reports <- got
				default:
					t.Errorf("unexpected device request: %s", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(site.Close)
			device, err := app.keyPouchDevice(site.URL, true)
			if err != nil {
				t.Fatal(err)
			}
			links, err := device.LoadProfileLinks()
			if err != nil {
				t.Fatal(err)
			}
			if err := links.Bind(recordID, profile.ProfileId); err != nil {
				t.Fatal(err)
			}

			if err := app.openKeyPouchRecord(context.Background(), site.URL, "create-open", ticket, func(int) bool { return true }); err != nil {
				t.Fatal(err)
			}
			if len(reports) != 1 {
				t.Fatalf("expected one report, got %d", len(reports))
			}
			want := report{ProfileID: profile.ProfileId, Opened: true}
			if got := <-reports; got != want {
				t.Fatalf("open report = %+v, want %+v", got, want)
			}
		})
	}
}

func TestKeyPouchOutlookCredentialHandoff(t *testing.T) {
	const (
		ticket       = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		route        = "/api/ant/device/instance-opens/" + ticket + "/"
		recordID     = 42
		recordEmail  = "record@example.test"
		outlookEmail = "mailbox@outlook.example.test"
		refreshEmail = "replacement@outlook.example.test"
		password     = "  synthetic----pass  "
		emailCodeURL = "https://mail.example.test/detail?email=mailbox@outlook.example.test"
		otherID      = "abcdefabcdefabcdefabcdefabcdefab"
		otherWarning = "existing instance warning"
	)
	for _, tc := range []struct {
		name                        string
		bad                         string
		rebind                      string
		autoNextEmail               string
		readiness, requests, stages int32
	}{
		{name: "new server", autoNextEmail: "owner@example.test", readiness: 1, requests: 1, stages: 1},
		{name: "older server with credential flags", bad: "legacy", readiness: 1, requests: 1, stages: 1},
		{name: "rebind extension excluded by profile", rebind: "disabled", readiness: 1, requests: 1, stages: 1},
		{name: "rebind extension not loaded", rebind: "unloaded", readiness: 1, requests: 1, stages: 1},
		{name: "wrong rebind extension identity", rebind: "identity", readiness: 1, requests: 1, stages: 1},
		{name: "wrong rebind extension directory", rebind: "directory", readiness: 1, requests: 1, stages: 1},
		{name: "modified rebind extension files", rebind: "files", readiness: 1, requests: 1, stages: 1},
		{name: "rebind display storage unavailable", rebind: "storage", readiness: 1, requests: 1, stages: 1},
		{name: "wrong live profile", bad: "profile"},
		{name: "wrong live extension directory", bad: "directory"},
		{name: "wrong runtime extension identity", bad: "identity"},
		{name: "modified extension files", bad: "files"},
		{name: "worker readiness timeout", bad: "worker", readiness: 1},
		{name: "credential request failure", bad: "request", readiness: 1, requests: 1},
		{name: "wrong response record", bad: "record", readiness: 1, requests: 1},
		{name: "empty password", bad: "empty", readiness: 1, requests: 1},
		{name: "extension declined staging", bad: "stage", readiness: 1, requests: 1, stages: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateKeyPouchUser(t)
			if tc.autoNextEmail != "" {
				if err := os.WriteFile(outlookAutoNextTestPath(t), []byte(tc.autoNextEmail+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			app, db := startPersistenceTestApp(t)
			m := app.browserMgr
			m.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
			m.ExtensionDAO = browser.NewSQLiteExtensionDAO(db.GetConn())
			if err := m.SyncBuiltinExtensions(); err != nil {
				t.Fatal(err)
			}
			profile := m.Profiles["target"]
			profile.ProfileName = recordEmail
			if tc.rebind == "unloaded" {
				profile.RuntimeWarning = otherWarning
			}
			if err := m.ProfileDAO.Upsert(profile); err != nil {
				t.Fatal(err)
			}
			dir := app.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
			rebindDir := app.resolveAppPath(filepath.Join("data", "extensions", browser.ChatGPTRebindExtensionID))
			if tc.rebind == "disabled" {
				if _, err := m.ExtensionDAO.SetProfileSettings(profile.ProfileId, []string{browser.OutlookLoginExtensionID}, true); err != nil {
					t.Fatal(err)
				}
			}
			if tc.bad == "files" {
				if err := os.WriteFile(filepath.Join(dir, "toolbar.js"), []byte("// modified"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.rebind == "files" {
				if err := os.WriteFile(filepath.Join(rebindDir, "panel.js"), []byte("// modified"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			profileDir := m.ResolveUserDataDir(profile)
			if err := os.MkdirAll(profileDir, 0700); err != nil {
				t.Fatal(err)
			}
			extensionID := browser.OutlookLoginExtensionID
			if tc.bad == "identity" {
				extensionID = otherID
			}
			handoffPage := "chrome-extension://" + extensionID + "/handoff.html"
			rebindID := browser.ChatGPTRebindExtensionID
			if tc.rebind == "identity" {
				rebindID = otherID
			}
			rebindPage := "chrome-extension://" + rebindID + "/handoff.html"
			gpt := testLocalGPTCredential()
			var workerReady atomic.Bool
			var readiness, requests, stages, clears atomic.Int32
			var displayWrites, displayClears, mailboxWrites atomic.Int32
			var refuseDisplayClear atomic.Bool
			var assignedEmail, displayedEmail atomic.Value
			assignedEmail.Store(outlookEmail)
			displayedEmail.Store("")
			var replay, unassigned, unavailable atomic.Bool
			debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/json/list":
					tabs := []map[string]string{{"type": "page", "id": "existing-tab"}}
					if tc.rebind == "identity" || tc.rebind == "directory" {
						tabs = append(tabs, map[string]string{
							"type": "page", "id": "unverified-panel",
							"url":                  "chrome-extension://" + browser.ChatGPTRebindExtensionID + "/panel.html",
							"webSocketDebuggerUrl": "ws://" + r.Host + "/devtools/page/unverified-panel",
						})
					}
					_ = json.NewEncoder(w).Encode(tabs)
					return
				case "/json/activate/existing-tab":
					w.WriteHeader(http.StatusOK)
					return
				case "/json/version":
					_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws://" + r.Host + "/devtools/browser/test"})
					return
				case "/devtools/page/unverified-panel":
					t.Error("selected a rebind panel by URL after its extension failed verification")
					http.NotFound(w, r)
					return
				}
				upgrader := websocket.Upgrader{}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				var currentPage, verifiedStorage string
				for {
					var req cdpMessage
					if conn.ReadJSON(&req) != nil {
						return
					}
					result := map[string]any{}
					switch req.Method {
					case "Target.createTarget":
						if req.Params["url"] != "chrome://version/" || req.Params["background"] != true {
							t.Error("expected a private extension inspection tab")
						}
						result["targetId"] = "handoff-tab"
					case "Target.closeTarget":
						if req.Params["targetId"] != "handoff-tab" {
							t.Error("attempted to close a tab unrelated to the handoff")
						}
					case "Extensions.getExtensions":
						loadedDir := dir
						if tc.bad == "directory" {
							loadedDir = filepath.Join(dir, "different")
						}
						extensions := []map[string]any{{"id": extensionID, "path": loadedDir}}
						if tc.rebind != "unloaded" {
							loadedRebindDir := rebindDir
							if tc.rebind == "directory" {
								loadedRebindDir = filepath.Join(rebindDir, "different")
							}
							extensions = append(extensions, map[string]any{"id": rebindID, "path": loadedRebindDir})
						}
						result["extensions"] = extensions
					case cdpMethodExtensionsLoad:
						expectedPath := ""
						if tc.rebind == "unloaded" || tc.rebind == "identity" || tc.rebind == "directory" {
							expectedPath = rebindDir
						} else if tc.bad == "directory" {
							expectedPath = dir
						}
						if expectedPath == "" || req.Params["path"] != expectedPath {
							t.Error("unexpected unpacked extension lookup in the credential handoff")
						}
						reply := map[string]any{"id": req.Id, "error": map[string]any{"code": -32000, "message": "Fixture extension unavailable"}}
						if conn.WriteJSON(reply) != nil {
							return
						}
						continue
					case "Page.navigate":
						currentPage, _ = req.Params["url"].(string)
						verifiedStorage = ""
						if currentPage != handoffPage && currentPage != rebindPage {
							t.Error("unexpected handoff page")
						}
					case "Runtime.evaluate":
						expression, _ := req.Params["expression"].(string)
						if strings.Contains(expression, "profile_path") {
							current := profileDir
							if tc.bad == "profile" {
								current = filepath.Join(profileDir, "different")
							}
							result["result"] = map[string]any{"value": filepath.Join(current, "Default")}
						} else if currentPage != "" && strings.Contains(expression, currentPage) && strings.Contains(expression, "chrome.storage?.session") {
							verifiedStorage = currentPage + "#session"
							result["result"] = map[string]any{"objectId": verifiedStorage}
						} else {
							t.Error("missing verification of the extension document")
						}
					case "Runtime.callFunctionOn":
						source, _ := req.Params["functionDeclaration"].(string)
						if r.URL.Path != "/devtools/page/handoff-tab" || verifiedStorage == "" || req.Params["objectId"] != verifiedStorage {
							t.Error("handoff used the wrong extension object")
						}
						if currentPage == rebindPage {
							for _, secret := range []string{password, gpt.Password, gpt.TOTPSecret, emailCodeURL} {
								if strings.Contains(source, secret) {
									t.Error("display command contains private credential data")
								}
							}
							switch {
							case strings.Contains(source, "clearChatGPTRebind()"):
								if !reflect.DeepEqual(req.Params["arguments"], []any{}) {
									t.Error("clearing a mailbox should not pass credentials")
								}
								if refuseDisplayClear.Load() {
									break
								}
								displayClears.Add(1)
								displayedEmail.Store("")
							case strings.Contains(source, "stageChatGPTRebindOutlookEmail(email)"):
								if !reflect.DeepEqual(req.Params["arguments"], []any{map[string]any{"value": assignedEmail.Load()}}) {
									t.Error("display handoff must contain only the assigned Outlook email")
								}
								if tc.rebind != "storage" {
									displayWrites.Add(1)
									displayedEmail.Store(assignedEmail.Load())
								}
							case strings.Contains(source, "stageChatGPTRebind(record)"):
								args, _ := req.Params["arguments"].([]any)
								var mailbox map[string]any
								if len(args) == 1 {
									record, _ := args[0].(map[string]any)
									mailbox, _ = record["value"].(map[string]any)
								}
								if mailbox["outlookEmail"] != assignedEmail.Load() || mailbox["emailCodeURL"] != emailCodeURL {
									t.Errorf("unexpected mailbox restage %#v", mailbox)
								}
								mailboxWrites.Add(1)
							default:
								t.Error("unexpected command in the rebind extension")
							}
							result["result"] = map[string]any{"value": tc.rebind != "storage" && !refuseDisplayClear.Load()}
							break
						}
						if strings.Contains(source, "waitForOutlookLoginWorker()") {
							readiness.Add(1)
							args, ok := req.Params["arguments"].([]any)
							if !ok || len(args) != 0 {
								t.Error("expected a credential-free readiness check")
							}
							workerReady.Store(tc.bad != "worker")
							result["result"] = map[string]any{"value": workerReady.Load()}
							break
						}
						if strings.Contains(source, "this.remove(['antOutlookLogin', 'outlookRecoveryNextEmail'])") {
							args, ok := req.Params["arguments"].([]any)
							if !ok || len(args) != 0 {
								t.Error("expected a credential-free clear")
							}
							clears.Add(1)
							result["result"] = map[string]any{"value": true}
							break
						}
						stages.Add(1)
						args := []any{
							map[string]any{"value": assignedEmail.Load()}, map[string]any{"value": password},
							map[string]any{"value": tc.autoNextEmail}, map[string]any{"value": emailCodeURL},
						}
						if !workerReady.Load() || !strings.Contains(source, "stageOutlookLogin(email, password, autoNextEmail, emailCodeURL)") ||
							!reflect.DeepEqual(req.Params["arguments"], args) {
							t.Error("wrong target or credentials in the Outlook handoff")
						}
						result["result"] = map[string]any{"value": tc.bad != "stage"}
					default:
						t.Errorf("unexpected CDP method %s", req.Method)
					}
					if conn.WriteJSON(map[string]any{"id": req.Id, "result": result}) != nil {
						return
					}
				}
			}))
			t.Cleanup(debug.Close)
			profile.Running, profile.DebugReady = true, true
			profile.DebugPort = debug.Listener.Addr().(*net.TCPAddr).Port
			if runtime.GOOS == "windows" {
				profile.Pid = 1
			}

			reports := make(chan string, 2)
			site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.Header.Get("X-Ant-Signature") == "" {
					t.Error("expected a signed device request")
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				switch r.URL.Path {
				case route + "claim":
					claim := keyPouchOpenClaim{
						Action: "create-open", RecordID: recordID, Email: recordEmail, GroupID: 1,
						GroupName: "original-group",
					}
					if tc.bad == "legacy" {
						claim.OpenOutlook, claim.OutlookCredentials = true, true
					} else if !replay.Load() {
						sync := !unassigned.Load()
						claim.OutlookCredentialSync = &sync
					}
					_ = json.NewEncoder(w).Encode(claim)
				case route + "outlook-credentials":
					requests.Add(1)
					var got struct {
						ID     string `json:"profile_id"`
						Record int64  `json:"record_id"`
						Email  string `json:"email"`
					}
					if err := json.NewDecoder(r.Body).Decode(&got); err != nil || got.ID != profile.ProfileId ||
						got.Record != recordID || got.Email != recordEmail || !workerReady.Load() {
						t.Error("credential requested before validating the associated instance and extension")
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if tc.bad == "request" || unavailable.Load() {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					responseRecord := recordID
					if tc.bad == "record" {
						responseRecord++
					}
					responsePassword := password
					if tc.bad == "empty" {
						responsePassword = ""
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"record_id": responseRecord, "outlook_email": assignedEmail.Load(), "password": responsePassword,
						"email_code_url": emailCodeURL,
					})
				case route + "complete", route + "fail":
					var receipt struct {
						ID     string `json:"profile_id"`
						Opened bool   `json:"opened"`
						Reason string `json:"reason"`
					}
					if err := json.NewDecoder(r.Body).Decode(&receipt); err != nil {
						t.Error(err)
					}
					if r.URL.Path == route+"complete" {
						if !receipt.Opened || receipt.ID != profile.ProfileId || receipt.Reason != "" {
							t.Error("incorrect instance-open receipt")
						}
						reports <- "opened"
					} else {
						reports <- receipt.Reason
					}
					_, _ = w.Write([]byte(`{}`))
				default:
					t.Errorf("unexpected device request to %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(site.Close)
			device, err := app.keyPouchDevice(site.URL, true)
			if err != nil {
				t.Fatal(err)
			}
			links, err := device.LoadProfileLinks()
			if err != nil {
				t.Fatal(err)
			}
			if err := links.Bind(recordID, profile.ProfileId); err != nil {
				t.Fatal(err)
			}
			if tc.name == "new server" {
				gpt.Site, gpt.RecordID, gpt.Email = site.URL, recordID, recordEmail
				if err := app.saveLocalGPTCredential(profile.ProfileId, gpt); err != nil {
					t.Fatal(err)
				}
			}
			if err := app.openKeyPouchRecord(context.Background(), site.URL, "create-open", ticket, func(int) bool { return true }); err != nil {
				t.Fatal(err)
			}
			want := "opened"
			if tc.bad != "" && tc.bad != "legacy" {
				want = "outlook_login_failed"
			}
			if len(reports) != 1 {
				t.Fatalf("expected exactly one open receipt, got %d", len(reports))
			}
			if got := <-reports; got != want || readiness.Load() != tc.readiness || requests.Load() != tc.requests || stages.Load() != tc.stages {
				t.Fatalf("got receipt %q, %d readiness checks, %d credential requests and %d staging commands", got, readiness.Load(), requests.Load(), stages.Load())
			}
			checkDisplay := func(email string, writes, clears, mailboxes int32) {
				t.Helper()
				if displayedEmail.Load() != email || displayWrites.Load() != writes || displayClears.Load() != clears || mailboxWrites.Load() != mailboxes {
					t.Fatalf("displayed email = %q, writes = %d, clears = %d, mailboxes = %d; want %q, %d, %d, %d",
						displayedEmail.Load(), displayWrites.Load(), displayClears.Load(), mailboxWrites.Load(), email, writes, clears, mailboxes)
				}
			}
			if want == "opened" && tc.rebind == "" {
				checkDisplay(outlookEmail, 1, 0, 1)
			} else {
				checkDisplay("", 0, 0, 0)
			}
			wantWarning := tc.rebind != "" && tc.rebind != "disabled"
			if strings.Contains(profile.RuntimeWarning, "换绑 Outlook") != wantWarning {
				t.Fatalf("unexpected runtime warning %q", profile.RuntimeWarning)
			}
			stored, err := keypouch.ReadLocalOutlookCredential(app.appRoot, profile.ProfileId)
			if err != nil {
				t.Fatal(err)
			}
			if tc.stages == 0 && stored != nil || tc.stages == 1 && (stored == nil || stored.Password != password || stored.Email != outlookEmail || stored.EmailCodeURL != emailCodeURL || stored.RecordEmail != recordEmail || stored.Site != site.URL || stored.RecordID != recordID) {
				t.Fatal("unexpected Outlook vault snapshot after handoff")
			}
			if tc.name != "new server" && tc.rebind != "unloaded" {
				return
			}
			openAgain := func(expectedReceipt string, expectedEmail string) {
				t.Helper()
				if err := app.openKeyPouchRecord(context.Background(), site.URL, "create-open", ticket, func(int) bool { return true }); err != nil {
					t.Fatal(err)
				}
				if len(reports) != 1 || <-reports != expectedReceipt {
					t.Fatal("unexpected open receipt")
				}
				c, err := keypouch.ReadLocalOutlookCredential(app.appRoot, profile.ProfileId)
				if err != nil || (c != nil) != (expectedEmail != "") || c != nil && c.Email != expectedEmail {
					t.Fatal("unexpected saved assignment")
				}
			}
			if tc.rebind == "unloaded" {
				unassigned.Store(true)
				openAgain("opened", "")
				checkDisplay("", 0, 0, 0)
				if profile.RuntimeWarning != otherWarning {
					t.Fatalf("unexpected warning after removing the assigned mailbox: %q", profile.RuntimeWarning)
				}
				return
			}
			replay.Store(true)
			openAgain("opened", outlookEmail)
			checkDisplay(outlookEmail, 1, 0, 1)
			if clears.Load() != 0 || requests.Load() != 1 || stages.Load() != 1 {
				t.Fatal("a completed ticket replay changed the saved assignment")
			}
			replay.Store(false)
			assignedEmail.Store(refreshEmail)
			openAgain("opened", refreshEmail)
			checkDisplay(refreshEmail, 2, 1, 2)
			if clears.Load() != 1 || requests.Load() != 2 || stages.Load() != 2 {
				t.Fatal("a fresh signed assignment must replace the previous mailbox")
			}
			// Chromium still has the rebind extension loaded after the user changes this profile's next-launch settings.
			if _, err := m.ExtensionDAO.SetProfileSettings(profile.ProfileId, []string{browser.OutlookLoginExtensionID}, true); err != nil {
				t.Fatal(err)
			}
			unassigned.Store(true)
			openAgain("opened", "")
			checkDisplay("", 2, 2, 2)
			if clears.Load() != 2 || requests.Load() != 2 || stages.Load() != 2 {
				t.Fatal("unassigning the mailbox must clear both extensions without requesting credentials")
			}
			if _, err := m.ExtensionDAO.SetProfileSettings(profile.ProfileId, nil, false); err != nil {
				t.Fatal(err)
			}
			unassigned.Store(false)
			openAgain("opened", refreshEmail)
			checkDisplay(refreshEmail, 3, 2, 3)
			unavailable.Store(true)
			openAgain("outlook_login_failed", "")
			checkDisplay("", 3, 3, 3)
			if clears.Load() != 3 || requests.Load() != 4 || stages.Load() != 3 {
				t.Fatal("a failed fresh delivery left the previous credentials available")
			}
			unavailable.Store(false)
			openAgain("opened", refreshEmail)
			refuseDisplayClear.Store(true)
			assignedEmail.Store(outlookEmail)
			openAgain("storage_error", refreshEmail)
			checkDisplay(refreshEmail, 4, 3, 4)
			if requests.Load() != 5 || stages.Load() != 4 {
				t.Fatal("requested a replacement before retiring the previous display")
			}
			refuseDisplayClear.Store(false)
			openAgain("opened", outlookEmail)
			checkDisplay(outlookEmail, 5, 4, 5)
		})
	}
}
