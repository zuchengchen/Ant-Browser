package backend

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"testing"

	"ant-chrome/backend/internal/config"

	"github.com/gorilla/websocket"
)

func TestOpenAIStartPageRecognizesOnlyMatchingPages(t *testing.T) {
	const usage = "https://platform.openai.com/settings/organization/usage"
	const login = "https://platform.openai.com/login?next="
	for _, tc := range []struct {
		address string
		want    string
	}{
		{config.ChatGPTHelpURL + "/?from=home#top", config.ChatGPTHelpURL},
		{config.OpenAIAnalyticsURL + "?range=7d", config.OpenAIAnalyticsURL},
		{usage + "/", config.OpenAIAnalyticsURL},
		{login + url.QueryEscape(config.OpenAIAnalyticsURL), config.OpenAIAnalyticsURL},
		{login + url.QueryEscape("/settings/organization/usage?range=7d"), config.OpenAIAnalyticsURL},
		{config.ChatGPTHelpURL + "-other", ""},
		{config.OpenAIAnalyticsURL + "/other", ""},
		{"https://help.openai.com.example/en/collections/3742473-chatgpt", ""},
		{"https://other.example/settings/organization/usage", ""},
		{login + url.QueryEscape("https://other.example/settings/organization/usage"), ""},
		{login + url.QueryEscape("https://user@platform.openai.com/settings/organization/usage"), ""},
		{login + "/unrelated", ""},
		{"about:blank", ""},
	} {
		if got := openAIStartPage(tc.address); got != tc.want {
			t.Errorf("openAIStartPage(%q) = %q, want %q", tc.address, got, tc.want)
		}
	}
}

func TestDeferredStartPagesPreserveRestoredTabs(t *testing.T) {
	const customPage = "https://example.test/start"
	for _, tc := range []struct {
		name     string
		restored []cdpTarget
		want     []string
	}{
		{
			name: "new profile",
			restored: []cdpTarget{
				{Type: "page", URL: "chrome://newtab/"},
				{Type: "iframe", URL: config.ChatGPTHelpURL},
				{Type: "service_worker", URL: config.OpenAIAnalyticsURL},
			},
			want: []string{customPage, config.ChatGPTHelpURL, config.OpenAIAnalyticsURL},
		},
		{
			name: "both restored",
			restored: []cdpTarget{
				{Type: "page", URL: config.ChatGPTHelpURL + "/"},
				{Type: "page", URL: "https://platform.openai.com/settings/organization/usage?range=7d"},
			},
			want: []string{customPage},
		},
		{
			name: "only analytics restored",
			restored: []cdpTarget{
				{Type: "page", URL: "https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fanalytics%2Foverview"},
				{Type: "page", URL: "https://example.test/history"},
			},
			want: []string{customPage, config.ChatGPTHelpURL},
		},
		{
			name:     "only help restored",
			restored: []cdpTarget{{Type: "page", URL: config.ChatGPTHelpURL}},
			want:     []string{customPage, config.OpenAIAnalyticsURL},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			created := make(chan string, 5)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/json/list":
					_ = json.NewEncoder(w).Encode(tc.restored)
				case "/json/version":
					_ = json.NewEncoder(w).Encode(cdpBrowserVersion{WebSocketDebuggerUrl: "ws://" + r.Host + "/browser"})
				case "/browser":
					upgrader := websocket.Upgrader{}
					conn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						t.Error(err)
						return
					}
					defer conn.Close()
					var command cdpMessage
					if err := conn.ReadJSON(&command); err != nil {
						t.Error(err)
						return
					}
					address, _ := command.Params["url"].(string)
					background, _ := command.Params["background"].(bool)
					if command.Method != "Target.createTarget" || background != (address != customPage) {
						t.Errorf("unexpected command: %+v", command)
					}
					created <- address
					_ = conn.WriteJSON(cdpResponse{Id: command.Id})
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			plan := deferredStartTargetsPlan{
				targets: []string{customPage, config.ChatGPTHelpURL, config.OpenAIAnalyticsURL, config.ChatGPTHelpURL + "/"},
				newTabs: true,
			}
			if err := openDeferredStartTargets(server.Listener.Addr().(*net.TCPAddr).Port, plan); err != nil {
				t.Fatal(err)
			}
			var got []string
			for len(created) > 0 {
				got = append(got, <-created)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("created %v, want %v", got, tc.want)
			}
		})
	}
}

func TestStartupRemovesOnlyOneUnusedBlankTab(t *testing.T) {
	const newTab = "chrome://newtab/"
	const historyPage = "https://example.test/history"
	for _, tc := range []struct {
		name, tabURL, currentURL string
		history                  []string
		opener, close            bool
	}{
		{"Chrome 150", newTab, newTab, []string{"chrome://new-tab-page-third-party/"}, false, true},
		{"Chromium", newTab, newTab, []string{"chrome://new-tab-page/"}, false, true},
		{"empty document", "about:blank", "about:blank", []string{"about:blank"}, false, true},
		{"back history", newTab, newTab, []string{historyPage, newTab}, false, false},
		{"unavailable history", newTab, newTab, nil, false, false},
		{"page navigated", newTab, historyPage, []string{newTab}, false, false},
		{"nonempty history entry", newTab, newTab, []string{historyPage}, false, false},
		{"opened by another page", "about:blank", "about:blank", []string{"about:blank"}, true, false},
		{"ordinary document", historyPage, historyPage, []string{historyPage}, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			closed := make(chan bool, 2)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/json/list":
					socket := "ws://" + r.Host
					_ = json.NewEncoder(w).Encode([]chatGPTPageTarget{
						{ID: "help", Type: "page", URL: config.ChatGPTHelpURL, Socket: socket + "/help"},
						{ID: "overview", Type: "page", URL: config.OpenAIAnalyticsURL, Socket: socket + "/overview"},
						{ID: "first", Type: "page", URL: tc.tabURL, Socket: socket + "/first"},
						{ID: "second", Type: "page", URL: tc.tabURL, Socket: socket + "/second"},
					})
				case "/first":
					upgrader := websocket.Upgrader{}
					conn, err := upgrader.Upgrade(w, r, nil)
					if err != nil {
						t.Error(err)
						return
					}
					defer conn.Close()
					for {
						var cmd cdpMessage
						if conn.ReadJSON(&cmd) != nil {
							return
						}
						result := map[string]any{}
						switch cmd.Method {
						case "Page.getNavigationHistory":
							var entries []map[string]string
							for _, address := range tc.history {
								entries = append(entries, map[string]string{"url": address})
							}
							result["entries"] = entries
						case "Target.getTargetInfo":
							info := map[string]string{"type": "page", "targetId": "first", "url": tc.currentURL}
							if tc.opener {
								info["openerId"] = "other-page"
							}
							result["targetInfo"] = info
						case "Page.close":
							closed <- true
						default:
							t.Errorf("unexpected call: %s", cmd.Method)
							return
						}
						_ = conn.WriteJSON(cdpResponse{Id: cmd.Id, Result: result})
					}
				default:
					t.Errorf("unexpected request to %s", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			port := server.Listener.Addr().(*net.TCPAddr).Port
			if err := openBrowserStartTargetsInNewTabs(port, config.DefaultBrowserStartURLs()); err != nil {
				t.Fatal(err)
			}
			if (len(closed) == 1) != tc.close {
				t.Fatalf("closed %d tabs, expected cleanup=%v", len(closed), tc.close)
			}
		})
	}
}
