package backend

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const mofaSyncGuidance = "此实例未登录 ChatGPT，也没有已同步的 GPT 账号。请先从 KeyPouch 将账号同步到此实例。"

func TestMofaTOTP(t *testing.T) {
	code, err := mofaTOTP("gez dgnbv gy3tqojq gezdgnbvgy3tqojq", time.Unix(59, 0))
	if err != nil || code != "287082" {
		t.Fatalf("TOTP result = %q, %v", code, err)
	}
	if _, err := mofaTOTP("not a base32 secret!", time.Now()); err == nil {
		t.Fatal("invalid seed accepted")
	}
}

func TestMofaAdministratorLoginWithTOTP(t *testing.T) {
	const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var fields map[string]string
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&fields) != nil || r.Header.Get("Origin") != "https://"+r.Host || r.Header.Get("Authorization") != "" {
			t.Error("bad login request envelope")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/api/v1/auth/login":
			if fields["email"] != "admin@example.test" || fields["password"] != "only-a-fixture" || len(fields) != 2 {
				t.Error("wrong administrator login fields")
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"requires_2fa":true,"temp_token":"challenge"}}`))
		case "/api/v1/auth/login/2fa":
			current, _ := mofaTOTP(seed, time.Now())
			previous, _ := mofaTOTP(seed, time.Now().Add(-30*time.Second))
			if fields["temp_token"] != "challenge" || (fields["totp_code"] != current && fields["totp_code"] != previous) || len(fields) != 2 {
				t.Error("wrong TOTP response fields")
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"session","user":{"role":"admin"}}}`))
		default:
			t.Error("unexpected authentication operation")
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client := mofaClient{site: server.URL, http: server.Client()}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := client.login(ctx, mofaImportSettings{Username: "admin@example.test", Password: "only-a-fixture", TOTPSecret: seed}); err != nil {
		t.Fatal(err)
	}
	if client.jwt != "session" {
		t.Fatal("administrator session was not established")
	}
}

func TestMofaRejectsLoginRedirect(t *testing.T) {
	redirect := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/another-origin-or-path", http.StatusTemporaryRedirect)
	}))
	defer redirect.Close()
	client := *redirect.Client()
	client.CheckRedirect = mofaHTTPClient.CheckRedirect
	auth := mofaClient{site: redirect.URL, http: &client}
	err := auth.login(context.Background(), mofaImportSettings{Username: "admin@example.test", Password: "only-a-fixture"})
	if err == nil || auth.jwt != "" {
		t.Fatal("redirect accepted as administrator login")
	}
}

func TestMofaImportEmailPreflight(t *testing.T) {
	app := newKeyPouchSettingsTestApp(t)
	const email = "owner@example.test"
	record := localGPTCredential{Site: "https://keys.example.test", RecordID: 1, Email: email}
	if err := app.saveLocalGPTCredential("bound", record); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, profileID, actual string
		sessionErr              error
		want                    string
	}{
		{"signed out without synced account", "unbound", "", errMofaBrowserLoginRequired, mofaSyncGuidance},
		{"synced record alone does not verify a session", "bound", "", errMofaBrowserLoginRequired, errMofaBrowserLoginRequired.Error()},
		{"failed record lookup", "", "", errMofaBrowserLoginRequired, "无法核对此实例的 GPT 同步记录，请在 KeyPouch 检查后重试"},
		{"connection failure", "unbound", "", errMofaBrowser, errMofaBrowser.Error()},
		{"unknown email", "unbound", "", nil, "未能核对本实例的 ChatGPT 邮箱"},
		{"wrong signed in account", "unbound", "other@example.test", nil, "本实例已登录的 ChatGPT 邮箱与实例名称不同，请核对后重试"},
		{"verified session without synced account", "unbound", "OWNER@example.test", nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := app.checkMofaImportEmail(tc.profileID, email, tc.actual, tc.sessionErr)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("verified session rejected: %v", err)
				}
			} else if err == nil || err.Error() != tc.want {
				t.Fatalf("preflight error = %v, want %q", err, tc.want)
			}
		})
	}
}

func TestMofaUnsyncedImportStopsBeforeContactingSite(t *testing.T) {
	isolateKeyPouchUser(t)
	app := ugCompatApp(t)
	p, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: "unsynced"})
	if err != nil {
		t.Fatal(err)
	}
	profile := app.browserMgr.Profiles[p.ProfileId]
	dir := app.browserMgr.ResolveUserDataDir(profile)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}

	var siteConnections atomic.Int32
	site := httptest.NewUnstartedServer(http.NotFoundHandler())
	site.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			siteConnections.Add(1)
		}
	}
	site.StartTLS()
	defer site.Close()
	if _, err := app.SaveMofaSettings(map[string]string{
		"siteUrl": site.URL, "username": "fixture-admin", "password": "fixture",
	}); err != nil {
		t.Fatal(err)
	}

	const tabID = "0123456789abcdef0123456789abcdef"
	var loginPageChecks, closedTabs atomic.Int32
	debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/json/version" {
			_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws://" + r.Host + "/devtools/browser/fixture"})
			return
		}
		var upgrader websocket.Upgrader
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		var address string
		for {
			var command cdpMessage
			if conn.ReadJSON(&command) != nil {
				return
			}
			result := map[string]any{}
			switch command.Method {
			case "Target.createTarget":
				if command.Params["url"] != "about:blank" || command.Params["background"] != true {
					t.Error("preflight did not open its own background tab")
				}
				result["targetId"] = tabID
			case "Page.navigate":
				address, _ = command.Params["url"].(string)
				if address != "chrome://version/" && address != "https://chatgpt.com/settings/account" {
					t.Errorf("unexpected preflight destination %q", address)
				}
			case "Runtime.evaluate":
				expression, _ := command.Params["expression"].(string)
				if address != "chrome://version/" || !strings.Contains(expression, "profile_path") {
					t.Error("expected the browser profile directory check")
					return
				}
				result["result"] = map[string]string{"value": filepath.Join(dir, "Default")}
			case "Page.getFrameTree":
				if address != "https://chatgpt.com/settings/account" {
					t.Error("account settings were not opened")
					return
				}
				loginPageChecks.Add(1)
				result["frameTree"] = map[string]any{"frame": map[string]string{"id": "main", "url": "https://auth.openai.com/log-in"}}
			case "Target.closeTarget":
				if command.Params["targetId"] != tabID {
					t.Error("preflight closed an unrelated tab")
				}
				closedTabs.Add(1)
			default:
				t.Errorf("unexpected preflight method %q", command.Method)
				return
			}
			if conn.WriteJSON(cdpResponse{Id: command.Id, Result: result}) != nil {
				return
			}
		}
	}))
	defer debug.Close()
	profile.Running, profile.DebugReady = true, true
	profile.DebugPort = debug.Listener.Addr().(*net.TCPAddr).Port

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response := httptest.NewRecorder()
	serveMofaToolbarImport(response, true, func(progress func(string)) (map[string]interface{}, error) {
		_, err := app.importMofaProfile(&mofaImportJob{ctx: ctx}, p.ProfileId, progress)
		return nil, err
	})
	replies := json.NewDecoder(response.Body)
	var reply mofaToolbarReply
	if err := replies.Decode(&reply); err != nil {
		t.Fatal(err)
	}
	if reply.Error != mofaSyncGuidance || reply.Result != nil || replies.Decode(&reply) != io.EOF {
		t.Fatal("the toolbar did not receive the sync guidance as its terminal result")
	}
	if loginPageChecks.Load() != 1 || closedTabs.Load() != 1 || siteConnections.Load() != 0 {
		t.Fatalf("login page checks = %d, closed tabs = %d, MOFA connections = %d", loginPageChecks.Load(), closedTabs.Load(), siteConnections.Load())
	}
}
