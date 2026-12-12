package backend

import (
	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestRunningProfileFingerprintExpectedArgsIgnoreExtraLaunchArgs(t *testing.T) {
	app := NewApp(t.TempDir())
	app.browserMgr = browser.NewManager(nil, app.appRoot)
	profile := &browser.Profile{
		ProfileId: "profile-running",
		Running:   true,
		LastLaunchArgs: []string{
			"--fingerprint=123",
			"--lang=zh-CN",
		},
	}

	expectedArgs := app.fingerprintCheckExpectedArgsForRunningProfile(profile, []string{"--timezone=Asia/Tokyo"})
	actual := buildBrowserFingerprintExpected(expectedArgs)
	if actual.Language != "zh-CN" {
		t.Fatalf("language = %q, want zh-CN", actual.Language)
	}
	if actual.Timezone != "" {
		t.Fatalf("timezone = %q, want no extra launch arg in running profile expected args", actual.Timezone)
	}
}

func TestJoinBrowserStartExtensionWarnings(t *testing.T) {
	if joined := joinBrowserStartExtensionWarnings(nil); joined != "" {
		t.Fatalf("nil warnings = %q, want empty", joined)
	}
	warnings := []error{
		errors.New("插件 A 安装失败"),
		nil,
		errors.New("插件 B 安装失败"),
	}
	joined := joinBrowserStartExtensionWarnings(warnings)
	if !strings.Contains(joined, "插件 A 安装失败") || !strings.Contains(joined, "插件 B 安装失败") {
		t.Fatalf("joined warnings = %q, want both entries", joined)
	}

	longWarning := errors.New(strings.Repeat("x", 600))
	joined = joinBrowserStartExtensionWarnings([]error{longWarning})
	if len(joined) != 503 || !strings.HasSuffix(joined, "…") {
		t.Fatalf("long warning not truncated: len=%d suffix=%q", len(joined), joined[len(joined)-3:])
	}
}

func TestPrepareBrowserLaunchContextRejectsRecoveredRuntimeForPortableSession(t *testing.T) {
	root := t.TempDir()
	coreDir := filepath.Join(root, "core")
	if err := os.MkdirAll(coreDir, 0o755); err != nil {
		t.Fatalf("create core directory failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(coreDir, "chrome.exe"), []byte("stub"), 0o755); err != nil {
		t.Fatalf("create fake browser executable failed: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.Browser.UserDataRoot = filepath.Join(root, "user-data")
	cfg.Browser.Cores = []config.BrowserCore{{CoreId: "core-1", CorePath: coreDir, IsDefault: true}}
	app := NewApp(root)
	app.config = cfg
	app.browserMgr = browser.NewManager(cfg, root)
	profile := &browser.Profile{ProfileId: "profile-1", ProfileName: "已有运行态", CoreId: "core-1", ProxyId: "__direct__", ProxyConfig: "direct://"}
	input := newBrowserStartInput(profile.ProfileId, nil, []string{"about:blank"}, true, false, true, "", "")
	input.RejectExistingRuntime = true

	oldFind := findBrowserUserDataProcesses
	findBrowserUserDataProcesses = func(userDataDir string) ([]browserUserDataProcess, error) {
		if userDataDir != app.browserMgr.ResolveUserDataDir(profile) {
			return nil, nil
		}
		return []browserUserDataProcess{{PID: 1001, CommandLine: `"C:\\chrome.exe" --user-data-dir="` + userDataDir + `"`}}, nil
	}
	t.Cleanup(func() { findBrowserUserDataProcesses = oldFind })

	_, _, _, _, _, err := app.prepareBrowserLaunchContext(input, profile, nil)
	if !errors.Is(err, errBrowserStartRejectedExistingRuntime) {
		t.Fatalf("portable session launch error = %v, want existing-runtime rejection", err)
	}
}

func TestPrepareBrowserStartPlanAddsOutlookBookmarkWithoutLaunchingIt(t *testing.T) {
	app, db := startPersistenceTestApp(t)
	if err := app.migrateBrowserStartupDefaults(db.GetConn()); err != nil {
		t.Fatal(err)
	}
	core := filepath.Join(app.appRoot, "chrome.exe")
	if err := os.WriteFile(core, nil, 0o755); err != nil {
		t.Fatal(err)
	}
	app.config.Browser.Cores = []config.BrowserCore{{CoreId: "test", CorePath: core, IsDefault: true}}
	profile := app.browserMgr.Profiles["target"]
	profile.CoreId = "test"
	sessionFile := filepath.Join(app.browserMgr.ResolveUserDataDir(profile), "Default", "Sessions", "Session_1")
	if err := os.MkdirAll(filepath.Dir(sessionFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sessionFile, []byte("previous session"), 0o600); err != nil {
		t.Fatal(err)
	}
	input := newBrowserStartInput(profile.ProfileId, nil, nil, false, false, true, "", "")
	plan, err := app.prepareBrowserStartPlan(input, profile)
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(sessionFile); err != nil || string(data) != "previous session" {
		t.Fatalf("session file changed before startup: %q, %v", data, err)
	}
	if !slices.Contains(plan.args, "--restore-last-session") || !slices.Contains(plan.args, "--hide-crash-restore-bubble") ||
		!plan.deferredStartNewTabs ||
		!slices.Equal(plan.deferredStartTargets, []string{config.ChatGPTHelpURL, config.OpenAIAnalyticsURL}) {
		t.Fatalf("expected session restore then both startup pages, got %v, %v", plan.args, plan.deferredStartTargets)
	}
	for _, arg := range plan.args {
		if strings.Contains(arg, browser.OutlookBookmarkURL) || strings.Contains(arg, browser.ChatGPTBookmarkURL) || openAIStartPage(arg) != "" || arg == "about:blank" {
			t.Fatalf("default launch argument includes a bookmark URL: %q", arg)
		}
	}
	data, err := os.ReadFile(filepath.Join(plan.userDataDir, "Default", "Bookmarks"))
	if err != nil {
		t.Fatal(err)
	}
	var bookmarks struct {
		Roots map[string]struct {
			Children []BrowserBookmark `json:"children"`
		} `json:"roots"`
	}
	if err := json.Unmarshal(data, &bookmarks); err != nil {
		t.Fatal(err)
	}
	bar := bookmarks.Roots["bookmark_bar"].Children
	for i, item := range bar {
		if item.URL == browser.ChatGPTBookmarkURL && i+1 < len(bar) && bar[i+1].URL == "https://outlook.live.com/mail" {
			return
		}
	}
	t.Fatalf("Outlook bookmark does not immediately follow ChatGPT: %v", bar)
}
