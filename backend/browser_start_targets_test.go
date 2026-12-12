package backend

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"

	"github.com/gorilla/websocket"
)

func TestBuildBrowserLaunchTargetsRestoresSessionThenDefersStartPages(t *testing.T) {
	launchTargets, deferredTargets, deferredNewTabs := buildBrowserLaunchTargets(nil, []string{"https://example.com"}, false, true, true)
	if len(launchTargets) != 0 {
		t.Fatalf("launchTargets = %#v, want empty so Chromium can restore session first", launchTargets)
	}
	if len(deferredTargets) != 1 || deferredTargets[0] != "https://example.com" {
		t.Fatalf("deferredTargets = %#v, want startup page deferred", deferredTargets)
	}
	if !deferredNewTabs {
		t.Fatal("deferredNewTabs = false, want true so startup pages do not replace restored tabs")
	}
}

func TestBuildBrowserLaunchArgsRestoresSessionEvenAfterCrash(t *testing.T) {
	args := buildBrowserLaunchArgs("profile-dir", 9222, "direct://", nil, nil, nil, nil, nil, true)
	for _, flag := range []string{"--restore-last-session", "--hide-crash-restore-bubble"} {
		if !slices.Contains(args, flag) {
			t.Errorf("args = %#v, missing %s", args, flag)
		}
	}
}

func TestBuildBrowserLaunchArgsOmitsRestoreLastSessionWhenDisabled(t *testing.T) {
	profileArgs, _ := sanitizeManagedLaunchArgs([]string{"--restore-last-session"})
	extraArgs, _ := sanitizeManagedLaunchArgs([]string{"--hide-crash-restore-bubble"})
	args := buildBrowserLaunchArgs("profile-dir", 9222, "direct://", nil, profileArgs, extraArgs, nil, nil, false)
	for _, flag := range []string{"--restore-last-session", "--hide-crash-restore-bubble"} {
		if slices.Contains(args, flag) {
			t.Errorf("args = %#v, want %s omitted when disabled", args, flag)
		}
	}
}

func TestBuildBrowserLaunchTargetsKeepsStartupPagesWhenRestoreDisabled(t *testing.T) {
	launchTargets, deferredTargets, deferredNewTabs := buildBrowserLaunchTargets(nil, []string{"https://example.com"}, false, false, false)
	if len(launchTargets) != 1 || launchTargets[0] != "https://example.com" {
		t.Fatalf("launchTargets = %#v, want startup page", launchTargets)
	}
	if len(deferredTargets) != 0 {
		t.Fatalf("deferredTargets = %#v, want empty", deferredTargets)
	}
	if deferredNewTabs {
		t.Fatal("deferredNewTabs = true, want false when startup pages are launch targets")
	}
}

func TestBuildBrowserLaunchTargetsLightStartDefersWithoutNewTabs(t *testing.T) {
	launchTargets, deferredTargets, deferredNewTabs := buildBrowserLaunchTargets(nil, []string{"https://example.com"}, false, false, true)
	if len(launchTargets) != 1 || launchTargets[0] != "about:blank" {
		t.Fatalf("launchTargets = %#v, want about:blank", launchTargets)
	}
	if len(deferredTargets) != 1 || deferredTargets[0] != "https://example.com" {
		t.Fatalf("deferredTargets = %#v, want startup page deferred", deferredTargets)
	}
	if deferredNewTabs {
		t.Fatal("deferredNewTabs = true, want false so light start can replace about:blank")
	}
}

func TestOpenBrowserStartTargetsNavigatesTheStartupPlaceholder(t *testing.T) {
	const startupURL = "https://example.com"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json":
			ws := "ws://" + r.Host
			_ = json.NewEncoder(w).Encode([]cdpTarget{
				{Type: "page", URL: "https://platform.openai.com/settings/organization/analytics/overview", WebSocketDebuggerUrl: ws + "/analytics"},
				{Type: "page", URL: "about:blank", WebSocketDebuggerUrl: ws + "/placeholder"},
			})
		case "/placeholder":
			upgrader := websocket.Upgrader{}
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			var command cdpMessage
			if err := conn.ReadJSON(&command); err != nil {
				t.Error(err)
				return
			}
			if command.Method != "Page.navigate" || command.Params["url"] != startupURL {
				t.Errorf("unexpected CDP command: %+v", command)
			}
			_ = conn.WriteJSON(cdpResponse{Id: command.Id})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	if err := openBrowserStartTargets(server.Listener.Addr().(*net.TCPAddr).Port, []string{startupURL}); err != nil {
		t.Fatalf("startup placeholder was not selected: %v", err)
	}
}

func TestProfileRestoreLastSessionOverridesBrowserDefault(t *testing.T) {
	cfg := &config.Config{}
	cfg.Browser.RestoreLastSession = false
	if !profileRestoreLastSession(&browser.Profile{RestoreLastSession: browser.RestoreLastSessionEnabled}, cfg) {
		t.Fatal("enabled profile override should restore session")
	}

	cfg.Browser.RestoreLastSession = true
	if profileRestoreLastSession(&browser.Profile{RestoreLastSession: browser.RestoreLastSessionDisabled}, cfg) {
		t.Fatal("disabled profile override should not restore session")
	}
	if !profileRestoreLastSession(&browser.Profile{RestoreLastSession: browser.RestoreLastSessionFollow}, cfg) {
		t.Fatal("follow profile should use browser default")
	}
}
