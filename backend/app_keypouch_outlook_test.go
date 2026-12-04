package backend

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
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
