package backend

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/keypouch"
	"github.com/gorilla/websocket"
)

func TestWaitForHandoffPageAllowsRestoredTabToAppear(t *testing.T) {
	var polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/json/list" {
			t.Errorf("unexpected handoff probe %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if polls.Add(1) == 1 {
			_, _ = w.Write([]byte(`[{"id":"worker","type":"service_worker"}]`))
			return
		}
		_, _ = w.Write([]byte(`[{"id":"restored","type":"page"}]`))
	}))
	defer server.Close()
	port := server.Listener.Addr().(*net.TCPAddr).Port
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := waitForHandoffPage(ctx, port); err != nil {
		t.Fatal(err)
	}
	if polls.Load() != 2 {
		t.Fatalf("polled %d times, want two", polls.Load())
	}
	cancel()
	if err := waitForHandoffPage(ctx, port); !errors.Is(err, errBackgroundWindowRequiresOpen) {
		t.Fatalf("cancelled wait returned %v", err)
	}
}

func TestKeyPouchCredentialRefreshBindsRecordAndClearsRemovedFields(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	app, _ := startPersistenceTestApp(t)
	id := "target"
	email := "profile@example.test"
	p := app.browserMgr.Profiles[id]
	p.ProfileName = email
	claim := keyPouchOpenClaim{Action: "create-open", RecordID: 42, Email: email, CredentialSync: true}
	const route = "/api/ant/device/instance-opens/test-ticket/"
	const binding = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	var response map[string]any
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			LoginReporting bool   `json:"login_reporting"`
			ID             int64  `json:"record_id"`
			Profile        string `json:"profile_id"`
			Email          string `json:"email"`
		}
		if r.Method != "POST" || r.URL.Path != route+"credentials" || r.Header.Get("X-Ant-Signature") == "" ||
			json.NewDecoder(r.Body).Decode(&request) != nil || request.LoginReporting || request.Profile != id || request.ID != claim.RecordID || request.Email != email {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		calls++
		_ = json.NewEncoder(w).Encode(response)
	}))
	defer server.Close()
	device, err := keypouch.NewDevice(server.URL, make([]byte, ed25519.SeedSize))
	if err != nil {
		t.Fatal(err)
	}
	refresh := func() error {
		return app.syncKeyPouchCredential(context.Background(), device, route, server.URL, claim, id)
	}
	check := func(password, seed string) {
		t.Helper()
		c, err := app.readLocalGPTCredential(id)
		if err != nil || c == nil || c.RecordID != claim.RecordID || c.Site != server.URL || c.Email != email || c.Password != password || c.TOTPSecret != seed || c.LoginBinding != "" {
			t.Fatal("stored credential did not match the expected snapshot")
		}
		if raw, _ := response["raw_info"].(string); raw != "" && c.RawInfo != raw {
			t.Fatal("stored raw information did not match the KeyPouch snapshot")
		}
	}
	for _, fields := range [][2]string{{"test pass", "test seed"}, {" changed password ", "changed seed"}} {
		response = map[string]any{"record_id": 42, "email": email, "password": fields[0], "totp_secret": fields[1], "raw_info": email + "|mailbox|token|client"}
		if fields[0] == " changed password " {
			response["login_binding"] = binding
		}
		if err := refresh(); err != nil {
			t.Fatal(err)
		}
		check(fields[0], fields[1])
	}
	for _, invalid := range []map[string]any{
		{"record_id": 41, "email": email, "password": "", "totp_secret": ""},
		{"record_id": 42, "email": "other@example.test", "password": "", "totp_secret": ""},
		{"record_id": 42, "email": email, "password": ""},
		{"record_id": 42, "email": email, "password": nil, "totp_secret": ""},
	} {
		response = invalid
		if refresh() == nil {
			t.Fatal("incomplete or mismatched response was accepted")
		}
		check(" changed password ", "changed seed")
	}
	response = map[string]any{"record_id": 42, "email": email, "password": "", "totp_secret": ""}
	other := app.browserMgr.Profiles["untouched"]
	savedDir := other.UserDataDir
	other.UserDataDir = p.UserDataDir
	if refresh() == nil {
		t.Fatal("two instances sharing a browser directory were accepted")
	}
	other.UserDataDir = savedDir
	if err := refresh(); err != nil {
		t.Fatal(err)
	}
	check("", "")
	if calls != 8 {
		t.Fatalf("signed server requests = %d, want 8", calls)
	}
}

func TestKeyPouchCredentialRefreshKeepsPendingLocalSecrets(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	app, _ := startPersistenceTestApp(t)
	id := "target"
	email := "pending@example.test"
	p := app.browserMgr.Profiles[id]
	p.ProfileName = email
	claim := keyPouchOpenClaim{Action: "create-open", RecordID: 42, Email: email, CredentialSync: true}
	const route = "/api/ant/device/instance-opens/test-ticket/"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"record_id": 42, "email": email, "password": "", "totp_secret": "", "raw_info": email + "|mailbox|token|client"})
	}))
	defer server.Close()
	device, err := keypouch.NewDevice(server.URL, make([]byte, ed25519.SeedSize))
	if err != nil {
		t.Fatal(err)
	}
	pending := localGPTCredential{
		Site: server.URL, RecordID: 42, Email: email,
		Password: "ChatGPT-pass-12", TOTPSecret: "JBSWY3DPEHPK3PXP",
		RawInfo: "local-raw", LoginSecretsPending: true,
	}
	if err := app.saveLocalGPTCredential(id, pending); err != nil {
		t.Fatal(err)
	}
	if err := app.syncKeyPouchCredential(context.Background(), device, route, server.URL, claim, id); err != nil {
		t.Fatal(err)
	}
	got, err := app.readLocalGPTCredential(id)
	if err != nil || got == nil || got.Password != pending.Password || got.TOTPSecret != pending.TOTPSecret ||
		!got.LoginSecretsPending || got.RawInfo != email+"|mailbox|token|client" {
		t.Fatalf("pending local secrets were replaced: %+v err=%v", got, err)
	}
}

func TestKeyPouchCredentialRefreshKeepsLocalRawInfo(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	app, _ := startPersistenceTestApp(t)
	id := "target"
	email := "owner@example.test"
	p := app.browserMgr.Profiles[id]
	p.ProfileName = email
	claim := keyPouchOpenClaim{Action: "create-open", RecordID: 42, Email: email, CredentialSync: true}
	const route = "/api/ant/device/instance-opens/test-ticket/"
	localRaw := email + "|local|token|client"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"record_id": 42, "email": email, "password": "remote-pass", "totp_secret": ""})
	}))
	defer server.Close()
	device, err := keypouch.NewDevice(server.URL, make([]byte, ed25519.SeedSize))
	if err != nil {
		t.Fatal(err)
	}
	if err := app.saveLocalGPTCredential(id, localGPTCredential{
		Site: server.URL, RecordID: 42, Email: email, RawInfo: localRaw,
	}); err != nil {
		t.Fatal(err)
	}
	if err := app.syncKeyPouchCredential(context.Background(), device, route, server.URL, claim, id); err != nil {
		t.Fatal(err)
	}
	got, err := app.readLocalGPTCredential(id)
	if err != nil || got == nil || got.Password != "remote-pass" || got.RawInfo != localRaw {
		t.Fatalf("local raw information was replaced: %+v err=%v", got, err)
	}
}

func TestGPTHandoffChecksProfileAndUnpackedExtension(t *testing.T) {
	const extID = "abcdefghijklmnopabcdefghijklmnop"
	for _, tc := range []struct {
		name, mismatch                                 string
		launch, rejectLaunch, loadLater, busy, desktop bool
	}{
		{name: "credential delivery"},
		{name: "credential delivery/load unpacked", loadLater: true},
		{name: "scoped desktop receipt", desktop: true},
		{name: "scoped desktop receipt/wrong profile", desktop: true, mismatch: "profile"},
		{name: "scoped desktop receipt/wrong extension", desktop: true, mismatch: "extension"},
		{name: "credential delivery/wrong profile", mismatch: "profile"},
		{name: "credential delivery/wrong extension", mismatch: "extension"},
		{name: "login launch", launch: true},
		{name: "login launch/load unpacked", launch: true, loadLater: true},
		{name: "login launch/wrong profile", launch: true, mismatch: "profile"},
		{name: "login launch/wrong extension", launch: true, mismatch: "extension"},
		{name: "login launch/extension refused", launch: true, rejectLaunch: true},
		{name: "login launch/instance busy", launch: true, busy: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profileDir, ext := t.TempDir(), t.TempDir()
			page := "chrome-extension://" + extID + "/handoff.html"
			if tc.launch {
				page = "chrome-extension://" + extID + "/" + gptRequestPage
			}
			sample := testLocalGPTCredential()
			sample.RawInfo = "synthetic mailbox data"
			var applied, closed, activated, issued atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/json/list" {
					_, _ = w.Write([]byte(`[{"type":"page","id":"original-tab"}]`))
					return
				}
				if r.URL.Path == "/json/version" {
					_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws://" + r.Host + "/devtools/browser/test"})
					return
				}
				upgrader := websocket.Upgrader{}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				for {
					var command cdpMessage
					if conn.ReadJSON(&command) != nil {
						return
					}
					result := map[string]any{}
					switch command.Method {
					case "Target.createTarget":
						if command.Params["url"] != "chrome://version/" || command.Params["background"] != true {
							t.Error("expected the private inspection tab")
							return
						}
						result["targetId"] = "temporary-tab"
					case "Target.closeTarget":
						if command.Params["targetId"] != "temporary-tab" {
							t.Error("attempted to close an unrelated tab")
							return
						}
						closed.Add(1)
					case "Target.activateTarget":
						if command.Params["targetId"] != "temporary-tab" {
							t.Error("attempted to activate an unrelated tab")
							return
						}
						activated.Add(1)
					case "Extensions.getExtensions":
						path := ext
						if tc.mismatch == "extension" {
							path = filepath.Join(ext, "different")
						}
						if tc.loadLater {
							result["extensions"] = []any{}
						} else {
							result["extensions"] = []map[string]string{{"id": extID, "path": path}}
						}
					case "Extensions.loadUnpacked":
						if tc.loadLater && command.Params["path"] == ext && tc.mismatch == "" {
							result["id"] = extID
							break
						}
						if tc.mismatch != "extension" {
							t.Error("unexpected unpacked extension load")
							return
						}
					case "Page.navigate":
						if command.Params["url"] != page || tc.mismatch != "" {
							t.Error("navigated to an unverified extension handoff")
							return
						}
					case "Runtime.evaluate":
						expr, _ := command.Params["expression"].(string)
						if strings.Contains(expr, "profile_path") {
							dir := profileDir
							if tc.mismatch == "profile" {
								dir = filepath.Join(profileDir, "different")
							}
							result["result"] = map[string]any{"value": filepath.Join(dir, "Default")}
						} else {
							if !strings.Contains(expr, extID) {
								t.Error("expected the handoff document to match the verified extension")
								return
							}
							if tc.launch {
								if !strings.Contains(expr, "accounts.html") {
									t.Error("expected the request tab to wait for the login page")
									return
								}
							} else if !strings.Contains(expr, page) {
								t.Error("expected the handoff document to match the verified extension")
								return
							}
							result["result"] = map[string]any{"objectId": "trusted-session"}
						}
					case "Runtime.callFunctionOn":
						args, _ := command.Params["arguments"].([]any)
						if command.Params["objectId"] != "trusted-session" {
							t.Error("missing pinned extension storage object or handoff argument")
							return
						}
						if len(args) != 1 {
							t.Error("expected only the local account")
							return
						}
						if tc.launch {
							source, _ := command.Params["functionDeclaration"].(string)
							if !strings.Contains(source, "startDesktopLogin(record)") || strings.Contains(source, "ticket") || strings.Contains(source, "antLocalGPT") {
								t.Error("expected an isolated login function pinned to the verified request tab")
								return
							}
						}
						arg, _ := args[0].(map[string]any)
						fields, _ := arg["value"].(map[string]any)
						if fields["email"] != sample.Email || fields["password"] != sample.Password || fields["totpSecret"] != sample.TOTPSecret ||
							fields["site"] != sample.Site || fields["recordId"] != float64(sample.RecordID) {
							t.Error("unexpected extension snapshot")
							return
						}
						for _, name := range []string{"ticket", "loginBinding", "loginAttempt", "rawInfo"} {
							if _, sent := fields[name]; sent {
								t.Errorf("unexpected %s in GPT handoff", name)
								return
							}
						}
						if (fields["desktopLogin"] != nil) != tc.desktop {
							t.Error("unexpected desktop grant state")
							return
						}
						applied.Add(1)
						result["result"] = map[string]any{"value": !tc.rejectLaunch}
						if tc.busy {
							result["result"] = map[string]any{"value": "busy"}
						}
					}
					if conn.WriteJSON(map[string]any{"id": command.Id, "result": result}) != nil {
						return
					}
				}
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			port := server.Listener.Addr().(*net.TCPAddr).Port
			var err error
			if tc.launch {
				_, err = launchGPTSession(ctx, port, profileDir, ext, func() (localGPTCredential, error) {
					return sample, nil
				})
			} else if tc.desktop {
				err = installGPTSessionWithReport(ctx, port, profileDir, ext, &sample, func(origin string) any {
					if origin != "chrome-extension://"+extID {
						t.Error("wrong grant origin")
					}
					issued.Add(1)
					return map[string]any{"grant": "fixture"}
				})
			} else {
				err = installGPTSession(ctx, port, profileDir, ext, &sample)
			}
			if wantErr := tc.mismatch != "" || tc.rejectLaunch || tc.busy; (err != nil) != wantErr {
				t.Fatalf("handoff error = %v, expected error: %t", err, wantErr)
			}
			if tc.busy && !errors.Is(err, errGPTLoginBusy) {
				t.Fatalf("handoff error = %v, want instance busy", err)
			}
			var wantApplied int32 = 1
			if tc.mismatch != "" {
				wantApplied = 0
			}
			if tc.desktop && issued.Load() != wantApplied {
				t.Fatal("issued grant outside verified handoff")
			}
			if calls := applied.Load(); calls != wantApplied {
				t.Fatalf("handoff calls = %d, want %d", calls, wantApplied)
			}
			if tc.launch && err == nil {
				if closed.Load() != 0 || activated.Load() != 0 {
					t.Fatal("expected the request tab to remain open in the background")
				}
			} else if closed.Load() != 1 || activated.Load() != 0 {
				t.Fatal("expected the temporary handoff tab to be closed")
			}
		})
	}
}
