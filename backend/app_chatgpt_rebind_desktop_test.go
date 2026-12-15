package backend

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/launchcode"
)

// Exercise the HTTP bridge against the real encrypted desktop, profile DAO,
// instance credentials and sync loop. The only external service is a fixture.
func TestChatGPTRebindDesktop(t *testing.T) {
	for _, mode := range []string{"offline-restart", "409", "server-error"} {
		t.Run(mode, func(t *testing.T) {
			isolateKeyPouchUser(t)
			app, _ := startPersistenceTestApp(t)
			app.backgroundTasksBlocked = true
			const uid = "0123456789abcdef0123456789abcdef"
			const from, to = "before@example.test", "after@example.test"
			const recID = 41
			const recordUID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
			const password = "private-fixture"
			var submitted atomic.Int32
			var remote atomic.Pointer[json.RawMessage]
			var paired atomic.Int32
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/login":
					w.Header().Set("X-Key-User", uid)
					http.SetCookie(w, &http.Cookie{Name: "km_session", Value: "synthetic"})
					io.WriteString(w, `{"user":{"id":7,"username":"fixture"},"csrf":"synthetic"}`)
				case "/api/events":
					w.WriteHeader(http.StatusNoContent)
				case "/api/desktop/pull":
					var batch store.DesktopBatch
					if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
						t.Error(err)
						w.WriteHeader(400)
						return
					}
					page := store.DesktopPage{Cursor: store.DesktopCursor{Database: uid, Generation: uid, Seq: 3, Token: uid}}
					if batch.Cursor.Seq == 0 {
						page.Changes = []store.DesktopChange{
							{Seq: 1, Token: strings.Repeat("1", 32), Kind: "users", ID: "7", UID: strings.Repeat("2", 32), Data: json.RawMessage(`{"id":7,"username":"fixture","totp_enabled":0,"disabled":0,"created_at":"2020-01-01T00:00:00Z","must_change_pw":0}`)},
							{Seq: 2, Token: strings.Repeat("4", 32), Kind: "grp", ID: "1", UID: strings.Repeat("3", 32), Data: json.RawMessage(`{"id":1,"name":"first","sort":1}`)},
							{Seq: 3, Token: uid, Kind: "record", ID: "41", UID: recordUID, Data: json.RawMessage(`{"id":41,"group_id":1,"username":"before@example.test","password":"private-fixture","totp_secret":"","fields":"{}","version":1,"created_by":7,"created_at":"2020-01-01T00:00:00Z","updated_by":7,"updated_at":"2020-01-01T00:00:00Z","deleted_at":null,"login_status":"success","prefix":"","logged_in":0,"refunded":0,"schedulable":1}`)},
						}
					}
					if saved := remote.Load(); saved != nil {
						page.Cursor.Seq, page.Cursor.Token = 4, strings.Repeat("5", 32)
						if batch.Cursor.Seq < 4 {
							page.Changes = append(page.Changes, store.DesktopChange{Seq: 4, Token: page.Cursor.Token, Kind: "record", ID: "41", UID: recordUID, Data: *saved})
						}
					}
					_ = json.NewEncoder(w).Encode(page)
				case "/api/desktop/push":
					var batch store.DesktopBatch
					if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
						t.Error(err)
						w.WriteHeader(400)
						return
					}
					for _, edit := range batch.Edits {
						if edit.Kind != "record" {
							continue
						}
						submitted.Add(1)
						if edit.UID != recordUID || edit.Base["username"] != from || edit.Next["username"] != to || edit.Next["password"] != password || edit.Next["login_status"] != "unverified" || edit.Next["schedulable"] != nil {
							t.Error("wrong queued identity or fields")
							w.WriteHeader(400)
							return
						}
						if mode == "409" {
							w.WriteHeader(http.StatusConflict)
							_ = json.NewEncoder(w).Encode(map[string]any{"error": "desktop_conflict", "conflict": store.DesktopConflict{DesktopEdit: edit, Remote: edit.Base, Fields: []string{"username"}}})
							return
						}
						if mode == "server-error" {
							w.WriteHeader(http.StatusServiceUnavailable)
							return
						}
						raw, err := json.Marshal(edit.Next)
						if err != nil {
							t.Error(err)
							w.WriteHeader(500)
							return
						}
						data := json.RawMessage(raw)
						remote.Store(&data)
					}
					_ = json.NewEncoder(w).Encode(map[string]string{"confirmed": batch.Op})
				case "/api/ant/device/records/username":
					paired.Add(1)
					w.WriteHeader(http.StatusConflict)
				default:
					t.Errorf("unexpected request to %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			})
			server := httptest.NewServer(handler)
			defer server.Close()
			t.Setenv("ANT_KEYPOUCH_URL", server.URL)
			c := app.keyDesktop()
			defer app.closeKeyDesktop()
			if r := c.Request("POST", "/api/login", "{}"); r.Status != 200 {
				t.Fatalf("login status %d", r.Status)
			}
			wait := func() {
				t.Helper()
				for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); {
					if s := c.Status(); s.State == "online" && !s.Initializing && s.Pending == 0 {
						return
					}
					time.Sleep(10 * time.Millisecond)
				}
				t.Fatal("desktop did not finish synchronization", c.Status().State)
			}
			wait()
			if err := c.Bind(recID, recordUID, "target"); err != nil {
				t.Fatal(err)
			}
			wait()
			profile := app.browserMgr.Profiles["target"]
			profile.ProfileName = from
			if err := app.browserMgr.ProfileDAO.Upsert(profile); err != nil {
				t.Fatal(err)
			}
			cached := localGPTCredential{Site: server.URL, RecordID: recID, Email: from, Password: password, LoginBinding: strings.Repeat("b", 32) + "." + strings.Repeat("c", 43)}
			if err := app.saveLocalGPTCredential("target", cached); err != nil {
				t.Fatal(err)
			}
			outlook := keypouch.LocalOutlookCredential{Site: server.URL, RecordID: recID, RecordEmail: from, Email: to, Password: "private-mailbox"}
			if err := keypouch.SaveLocalOutlookCredential(app.appRoot, "target", outlook); err != nil {
				t.Fatal(err)
			}
			bridge := launchcode.NewTestHandler(launchcode.NewLaunchServer(nil, app, nil, 0))
			post := func(profileID string, checkOnly bool, status int) chatGPTRebindApplyResult {
				t.Helper()
				payload, _ := json.Marshal(map[string]any{"site": server.URL, "recordId": recID, "profileId": profileID, "from": from, "to": to, "checkOnly": checkOnly})
				req := httptest.NewRequest(http.MethodPost, "/api/chatgpt-rebind/applied", bytes.NewReader(payload))
				req.Header.Set("Origin", "chrome-extension://"+browser.ChatGPTRebindExtensionID)
				reply := httptest.NewRecorder()
				bridge.ServeHTTP(reply, req)
				var result chatGPTRebindApplyResult
				if reply.Code != status || json.Unmarshal(reply.Body.Bytes(), &result) != nil || strings.Contains(reply.Body.String(), "private-") {
					t.Fatalf("unexpected HTTP result %d", reply.Code)
				}
				return result
			}
			post("untouched", false, 409)
			post("target", true, 409)
			if s := c.Status(); s.Pending != 0 || profile.ProfileName != from {
				t.Fatal("write happened before an eligible request")
			}
			if mode == "offline-restart" {
				server.Close()
			}
			result := post("target", false, 200)
			if !result.LocalSaved || result.UsernameUpdated || result.ProfileName != to || paired.Load() != 0 {
				t.Fatal("missing local receipt or duplicate uploader")
			}
			verify := func() {
				t.Helper()
				p, e := c.Profile(recID)
				if e != nil || p.UID != recordUID || p.Email != to || p.Password != password {
					t.Fatal("desktop record not updated")
				}
				gpt, e := app.readLocalGPTCredential("target")
				if e != nil || gpt == nil || gpt.Email != to || gpt.Password != password || gpt.LoginBinding != "" {
					t.Fatal("stale login identity")
				}
				mail, e := keypouch.ReadLocalOutlookCredential(app.appRoot, "target")
				if e != nil || mail == nil || mail.RecordEmail != to || mail.Email != to || mail.Password != outlook.Password {
					t.Fatal("wrong Outlook cache")
				}
				stored, e := app.browserMgr.ProfileDAO.GetById("target")
				if e != nil || stored == nil || stored.ProfileName != to {
					t.Fatal("profile rename not persisted")
				}
			}
			verify()
			switch mode {
			case "409":
				if !result.Conflict || result.Offline || result.UsernameError == "" || submitted.Load() != 1 || c.Status().Conflicts != 1 {
					t.Fatal("conflict was not surfaced")
				}
				post("target", false, 409)
				if submitted.Load() != 1 {
					t.Fatal("conflict was retried as another mutation")
				}
			case "server-error":
				if !result.Pending || result.Offline || result.Conflict || submitted.Load() == 0 {
					t.Fatal("server error treated as safe offline")
				}
			case "offline-restart":
				if !result.Offline || !result.Pending || result.Conflict || c.Status().Pending != 1 {
					t.Fatal("offline queue not acknowledged")
				}
				app.closeKeyDesktop()
				c = app.keyDesktop()
				verify()
				if c.Status().Pending != 1 || !post("target", true, 200).Offline {
					t.Fatal("offline queue lost on restart")
				}
				listener, err := net.Listen("tcp", server.Listener.Addr().String())
				if err != nil {
					t.Fatal(err)
				}
				restarted := httptest.NewUnstartedServer(handler)
				_ = restarted.Listener.Close()
				restarted.Listener = listener
				restarted.Start()
				defer restarted.Close()
				if _, err := c.Control("sync", "{}"); err != nil {
					t.Fatal(err)
				}
				wait()
				confirmed := post("target", false, 200)
				if !confirmed.LocalSaved || !confirmed.UsernameUpdated || confirmed.Offline || confirmed.Conflict || confirmed.Pending || submitted.Load() != 1 || remote.Load() == nil || paired.Load() != 0 {
					t.Fatal("server readback or idempotence failure")
				}
				app.closeKeyDesktop()
				c = app.keyDesktop()
				wait()
				verify()
			}
		})
	}
}

func TestRebindLegacyPairedRequiresMatchingReadback(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	const from, to = "old@example.test", "new@example.test"
	replies := []string{
		`{"username":"other@example.test","updated":true}`,
		`{"username":"new@example.test","skipped":"not-supported"}`,
		`{"username":"new@example.test","updated":true}`,
		`{"username":"new@example.test","skipped":"current"}`,
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		i := int(calls.Add(1)) - 1
		if r.URL.Path != "/api/ant/device/records/username" || r.Header.Get("X-Ant-Signature") == "" || i >= len(replies) {
			t.Error("unexpected paired request")
			w.WriteHeader(400)
			return
		}
		io.WriteString(w, replies[i])
	}))
	defer server.Close()
	t.Setenv("ANT_KEYPOUCH_URL", server.URL)
	defer app.closeKeyDesktop()
	if _, err := app.keyPouchDevice(server.URL, true); err != nil {
		t.Fatal(err)
	}
	profile := app.browserMgr.Profiles["target"]
	profile.ProfileName = from
	if err := app.browserMgr.ProfileDAO.Upsert(profile); err != nil {
		t.Fatal(err)
	}
	outlook := keypouch.LocalOutlookCredential{Site: server.URL, RecordID: 9, RecordEmail: from, Email: to, Password: "synthetic"}
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, "target", outlook); err != nil {
		t.Fatal(err)
	}
	for i := range replies {
		result, err := app.ApplyChatGPTRebindFromLaunch(launchcode.ChatGPTRebindApplyRequest{Site: server.URL, RecordID: 9, ProfileID: "target", From: from, To: to})
		if err != nil || result.LocalSaved || result.Pending || result.Offline || result.Conflict || result.ProfileName != to ||
			(result.UsernameError != "") != (i < 2) || result.UsernameUpdated != (i == 2) || (result.UsernameSkipped == "current") != (i == 3) {
			t.Fatalf("invalid receipt at step %d, err = %v", i, err)
		}
	}
	if calls.Load() != int32(len(replies)) {
		t.Fatal("unexpected paired write count")
	}
}
