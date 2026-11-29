package backend

import (
	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"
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

func TestPrepareBrowserStartPlanFirstLaunchTabs(t *testing.T) {
	chatGPT := "https://chatgpt.com/"
	outlook := "https://outlook.live.com/mail/"
	custom := "https://example.com/"
	tests := []struct {
		name         string
		files        []string
		defaultURLs  []string
		startURLs    []string
		launchArgs   []string
		skipDefaults bool
		noRestore    bool
		wantArgs     []string
		wantDeferred []string
	}{
		{name: "new profile", wantArgs: []string{chatGPT, outlook}},
		{name: "new profile without session restore", noRestore: true, wantArgs: []string{chatGPT, outlook}},
		{
			name:     "retry after Ant prepares the directory",
			files:    []string{"First Run", "Default/Preferences"},
			wantArgs: []string{chatGPT, outlook},
		},
		{
			name:        "keep configured pages and move Outlook after ChatGPT",
			defaultURLs: []string{outlook, custom, "https://chatgpt.com", "https://example.org/"},
			wantArgs:    []string{custom, chatGPT, outlook, "https://example.org/"},
		},
		{name: "initialized browser", files: []string{"Local State"}},
		{name: "initialized browser with saved version", files: []string{"Last Version"}},
		{name: "preserve preseeded session", files: []string{"Default/Sessions/Session_100"}},
		{name: "preserve legacy session", files: []string{"Default/Last Session"}},
		{
			name:       "preserve preseeded session in another Chrome profile",
			files:      []string{"Profile 1/Sessions/Session_100"},
			launchArgs: []string{"--profile-directory=Profile 1"},
		},
		{name: "explicit startup URL", startURLs: []string{custom}, wantDeferred: []string{custom}},
		{name: "skip default URLs", skipDefaults: true},
		{name: "copied URL arguments", launchArgs: []string{chatGPT, outlook}, wantArgs: []string{chatGPT, outlook}},
		{name: "app window target", launchArgs: []string{"--app=https://example.com/"}},
		{
			name:         "headless Chromium",
			launchArgs:   []string{"--headless=new"},
			wantArgs:     []string{"about:blank"},
			wantDeferred: []string{chatGPT, outlook},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			app, _ := startPersistenceTestApp(t)
			app.config.Browser.RestoreLastSession = !tt.noRestore
			app.config.Browser.DefaultStartURLs = tt.defaultURLs
			core := filepath.Join(app.appRoot, "chrome.exe")
			if err := os.WriteFile(core, nil, 0o755); err != nil {
				t.Fatal(err)
			}
			app.config.Browser.Cores = []config.BrowserCore{{CoreId: "test", CorePath: core, IsDefault: true}}
			profile := app.browserMgr.Profiles["target"]
			profile.CoreId = "test"
			profile.LaunchArgs = tt.launchArgs
			userDataDir := app.browserMgr.ResolveUserDataDir(profile)
			if err := os.MkdirAll(filepath.Join(userDataDir, "Default", "Sessions"), 0o755); err != nil {
				t.Fatal(err)
			}
			for _, name := range tt.files {
				path := filepath.Join(userDataDir, name)
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			input := newBrowserStartInput(profile.ProfileId, nil, tt.startURLs, tt.skipDefaults, false, true, "", "")
			plan, err := app.prepareBrowserStartPlan(input, profile)
			if err != nil {
				t.Fatal(err)
			}
			var actual []string
			for _, arg := range plan.args {
				if arg == "about:blank" || strings.HasPrefix(arg, "https://") {
					actual = append(actual, arg)
				}
			}
			if !slices.Equal(actual, tt.wantArgs) || !slices.Equal(plan.deferredStartTargets, tt.wantDeferred) {
				t.Fatalf("URL arguments %v and delayed URLs %v, want %v and %v", actual, plan.deferredStartTargets, tt.wantArgs, tt.wantDeferred)
			}
		})
	}
}
