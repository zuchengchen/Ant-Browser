package backend

import (
	"context"
	"encoding/json"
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
	"github.com/gorilla/websocket"
)

func TestKeyPouchOpenOutlookUsesSignedClaim(t *testing.T) {
	const outlookURL = "https://outlook.live.com/mail/?prompt=select_account"
	const ticket = "test-ticket"
	const recordID = 42
	for _, tc := range []struct {
		name        string
		openOutlook bool
		rejectOpen  bool
	}{
		{name: "legacy claim"},
		{name: "open Outlook", openOutlook: true},
		{name: "report opening failure", openOutlook: true, rejectOpen: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateKeyPouchUser(t)
			app, db := startPersistenceTestApp(t)
			app.browserMgr.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
			profile := app.browserMgr.Profiles["target"]
			profile.ProfileName = "record@example.invalid"
			// The CDP failure must also fail the browser-process fallback.
			profile.CoreId = "missing-test-core"
			if err := app.browserMgr.ProfileDAO.Upsert(profile); err != nil {
				t.Fatal(err)
			}

			var opens atomic.Int32
			var wantOpens int32
			if tc.openOutlook {
				wantOpens = 1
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
					upgrader := websocket.Upgrader{}
					conn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						t.Error(err)
						return
					}
					defer conn.Close()
					var req cdpMessage
					if err := conn.ReadJSON(&req); err != nil || req.Method != "Target.createTarget" || req.Params["url"] != outlookURL {
						t.Errorf("unexpected CDP request: %+v, %v", req, err)
						return
					}
					opens.Add(1)
					if tc.rejectOpen {
						_ = conn.WriteJSON(map[string]any{"id": req.Id, "error": map[string]string{"message": "test opening failure"}})
						return
					}
					_ = conn.WriteJSON(map[string]any{"id": req.Id, "result": map[string]string{"targetId": "outlook-tab"}})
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
			if tc.openOutlook {
				claim["open_outlook"] = true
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
					if got.Opened != (r.URL.Path == path+"complete") || opens.Load() != wantOpens {
						t.Errorf("incorrect report after %d Outlook attempts: %s, %+v", opens.Load(), r.URL.Path, got)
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
			if tc.rejectOpen {
				want = report{Reason: "outlook_open_failed"}
			}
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
		password     = "  synthetic----pass  "
		otherID      = "abcdefabcdefabcdefabcdefabcdefab"
	)
	for _, tc := range []struct {
		name                        string
		bad                         string
		readiness, requests, starts int32
	}{
		{name: "matched instance", readiness: 1, requests: 1, starts: 1},
		{name: "wrong live profile", bad: "profile"},
		{name: "wrong live extension directory", bad: "directory"},
		{name: "wrong runtime extension identity", bad: "identity"},
		{name: "modified extension files", bad: "files"},
		{name: "worker readiness timeout", bad: "worker", readiness: 1},
		{name: "credential request failure", bad: "request", readiness: 1, requests: 1},
		{name: "wrong response record", bad: "record", readiness: 1, requests: 1},
		{name: "extension declined", bad: "start", readiness: 1, requests: 1, starts: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateKeyPouchUser(t)
			app, db := startPersistenceTestApp(t)
			m := app.browserMgr
			m.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
			m.ExtensionDAO = browser.NewSQLiteExtensionDAO(db.GetConn())
			if err := m.SyncBuiltinExtensions(); err != nil {
				t.Fatal(err)
			}
			profile := m.Profiles["target"]
			profile.ProfileName = recordEmail
			if err := m.ProfileDAO.Upsert(profile); err != nil {
				t.Fatal(err)
			}
			dir := app.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
			if tc.bad == "files" {
				if err := os.WriteFile(filepath.Join(dir, "toolbar.js"), []byte("// modified"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			profileDir := m.ResolveUserDataDir(profile)
			extensionID := browser.OutlookLoginExtensionID
			if tc.bad == "identity" {
				extensionID = otherID
			}
			handoffPage := "chrome-extension://" + extensionID + "/handoff.html"
			var verified, workerReady atomic.Bool
			var readiness, requests, starts atomic.Int32
			debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/json/list":
					_, _ = w.Write([]byte(`[{"type":"page","id":"existing-tab"}]`))
					return
				case "/json/activate/existing-tab":
					w.WriteHeader(http.StatusOK)
					return
				case "/json/version":
					_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws://" + r.Host + "/devtools/browser/test"})
					return
				}
				upgrader := websocket.Upgrader{}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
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
						result["extensions"] = []map[string]any{{"id": extensionID, "path": loadedDir}}
					case "Page.navigate":
						if req.Params["url"] != handoffPage {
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
						} else if strings.Contains(expression, handoffPage) && strings.Contains(expression, "chrome.storage?.session") {
							verified.Store(true)
							result["result"] = map[string]any{"objectId": "outlook-extension-session"}
						} else {
							t.Error("missing verification of the extension document")
						}
					case "Runtime.callFunctionOn":
						source, _ := req.Params["functionDeclaration"].(string)
						if r.URL.Path != "/devtools/page/handoff-tab" || !verified.Load() || req.Params["objectId"] != "outlook-extension-session" {
							t.Error("handoff used the wrong extension object")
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
						starts.Add(1)
						args := []any{map[string]any{"value": ticket}, map[string]any{"value": outlookEmail}, map[string]any{"value": password}}
						if !workerReady.Load() || !strings.Contains(source, "startOutlookLogin(ticket, email, password)") ||
							!reflect.DeepEqual(req.Params["arguments"], args) {
							t.Error("wrong target or credentials in the Outlook handoff")
						}
						result["result"] = map[string]any{"value": tc.bad != "start"}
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
					_ = json.NewEncoder(w).Encode(keyPouchOpenClaim{
						Action: "create-open", RecordID: recordID, Email: recordEmail, GroupID: 1,
						GroupName: "original-group", OpenOutlook: true, OutlookCredentials: true,
					})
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
					if tc.bad == "request" {
						w.WriteHeader(http.StatusServiceUnavailable)
						return
					}
					responseRecord := recordID
					if tc.bad == "record" {
						responseRecord++
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"record_id": responseRecord, "outlook_email": outlookEmail, "password": password})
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
			if err := app.openKeyPouchRecord(context.Background(), site.URL, "create-open", ticket, func(int) bool { return true }); err != nil {
				t.Fatal(err)
			}
			want := "opened"
			if tc.bad != "" {
				want = "outlook_login_failed"
			}
			if len(reports) != 1 {
				t.Fatalf("expected exactly one open receipt, got %d", len(reports))
			}
			if got := <-reports; got != want || readiness.Load() != tc.readiness || requests.Load() != tc.requests || starts.Load() != tc.starts {
				t.Fatalf("got receipt %q, %d readiness checks, %d credential requests and %d start commands", got, readiness.Load(), requests.Load(), starts.Load())
			}
		})
	}
}
