package browser

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"testing"
)

func TestVerifyBuiltinExtensionFilesIgnoresEditorTempFiles(t *testing.T) {
	dir := t.TempDir()
	if err := writeBuiltinExtensionFiles("builtinassets/chatgpt-rebind", dir); err != nil {
		t.Fatal(err)
	}
	if err := VerifyChatGPTRebindFiles(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".grok-write-fixture.tmp"), []byte("partial write"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyChatGPTRebindFiles(dir); err != nil {
		t.Fatalf("temp editor file rejected the bundle: %v", err)
	}
}

func TestGPTCredentialDestinationMatchesBundledExtension(t *testing.T) {
	dir := t.TempDir()
	if err := writeBuiltinExtensionFiles("builtinassets/keypouch-gpt", dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "site.json"), []byte(`{"site":"https://vault.example.test"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyKeyPouchGPTFiles(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "login.js"), []byte("/* incomplete backup */"), 0600); err != nil {
		t.Fatal(err)
	}
	if VerifyKeyPouchGPTFiles(dir) == nil {
		t.Fatal("same-version modified installation was trusted")
	}
}

func TestSyncRepairsKeyPouchGPTWithLeftoverScript(t *testing.T) {
	manager := newIsolationManager(t)
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	extension, err := manager.ExtensionDAO.Get(KeyPouchGPTExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	site := filepath.Join(extension.InstallDir, "site.json")
	settings := []byte(`{"site":"https://vault.example.test"}`)
	if err := os.WriteFile(site, settings, 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(site, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := manager.ExtensionDAO.SetDefaultInstall(KeyPouchGPTExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := manager.ExtensionDAO.SetEnabled(KeyPouchGPTExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := VerifyKeyPouchGPTFiles(extension.InstallDir); err != nil {
		t.Fatalf("fresh extension failed credential verification: %v", err)
	}
	leftover := filepath.Join(extension.InstallDir, "toolbar-older-build.js")
	if err := os.WriteFile(leftover, []byte("// previous build"), 0o600); err != nil {
		t.Fatal(err)
	}
	if VerifyKeyPouchGPTFiles(extension.InstallDir) == nil {
		t.Fatal("credential verification accepted a leftover script")
	}
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	if err := VerifyKeyPouchGPTFiles(extension.InstallDir); err != nil {
		t.Fatalf("repaired extension failed credential verification: %v", err)
	}
	if _, err := os.Lstat(leftover); !os.IsNotExist(err) {
		t.Fatalf("leftover script was not removed: %v", err)
	}
	if got, err := os.ReadFile(site); err != nil || !slices.Equal(got, settings) {
		t.Fatalf("KeyPouch site changed after repair: %q, %v", got, err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(site)
		if err != nil {
			t.Fatal(err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("KeyPouch site permissions after repair = %o, want 600", perm)
		}
	}
	repaired, err := manager.ExtensionDAO.Get(KeyPouchGPTExtensionID)
	if err != nil || repaired.Enabled || repaired.DefaultInstall {
		t.Fatalf("extension settings changed after repair: %+v, %v", repaired, err)
	}
}

func TestSyncBuiltinExtensionsInstallsWithoutDefaultInstall(t *testing.T) {
	manager := newIsolationManager(t)
	spec := builtinExtensionSpecs[0]

	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatalf("SyncBuiltinExtensions returned error: %v", err)
	}

	extension, err := manager.ExtensionDAO.Get(spec.ID)
	if err != nil {
		t.Fatalf("Get returned error: %v", err)
	}
	if !extension.Enabled {
		t.Fatalf("extension = %#v, want enabled", extension)
	}
	if extension.DefaultInstall {
		t.Fatalf("extension = %#v, 内置插件不应默认安装到实例", extension)
	}
	manifestPath := filepath.Join(extension.InstallDir, "manifest.json")
	data, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("内置插件未解包: %v", err)
	}
	var manifest struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatalf("manifest 解析失败: %v", err)
	}
	if extension.Version != manifest.Version {
		t.Fatalf("version = %q, want %q", extension.Version, manifest.Version)
	}
}

// 重复启动不能覆盖用户对内置插件的开关设置。
func TestSyncBuiltinExtensionsKeepsUserSettings(t *testing.T) {
	manager := newIsolationManager(t)
	spec := builtinExtensionSpecs[0]

	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatalf("SyncBuiltinExtensions returned error: %v", err)
	}
	if err := manager.ExtensionDAO.SetDefaultInstall(spec.ID, false); err != nil {
		t.Fatalf("SetDefaultInstall returned error: %v", err)
	}
	if err := manager.ExtensionDAO.SetEnabled(spec.ID, false); err != nil {
		t.Fatalf("SetEnabled returned error: %v", err)
	}

	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatalf("SyncBuiltinExtensions (second) returned error: %v", err)
	}

	extension, err := manager.ExtensionDAO.Get(spec.ID)
	if err != nil {
		t.Fatalf("Get returned error: %v", err)
	}
	if extension.DefaultInstall {
		t.Fatal("重复同步把用户的默认安装设置改回去了")
	}
	if extension.Enabled {
		t.Fatal("重复同步把用户的启用状态改回去了")
	}
}

func TestInstallDefaultExtensionsToConfiguredProfilesAddsAllDefaults(t *testing.T) {
	m := newIsolationManager(t)
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	outlook, err := m.ExtensionDAO.Get(OutlookLoginExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ExtensionDAO.SetProfileSettings("manual", []string{OutlookLoginExtensionID}, true); err != nil {
		t.Fatal(err)
	}
	if err := m.InstallDefaultExtensionsToConfiguredProfiles(); err != nil {
		t.Fatal(err)
	}
	got := m.ProfileExtensionLoadPaths(&Profile{ProfileId: "manual"})
	defaults, err := m.ExtensionDAO.ListDefaultInstall()
	if err != nil {
		t.Fatal(err)
	}
	want := make([]string, 0, len(defaults))
	for _, extension := range defaults {
		if extension.Enabled {
			want = append(want, extension.InstallDir)
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("manual loads %v, want all defaults %v (seed %s)", got, want, outlook.InstallDir)
	}
}

func TestSyncBuiltinVersionUpdateAddsToConfiguredProfiles(t *testing.T) {
	m := newIsolationManager(t)
	dao := m.ExtensionDAO
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	setup, err := dao.Get(ChatGPTEmailSetupExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	outlook, err := dao.Get(OutlookLoginExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := dao.SetProfileSettings("manual", []string{OutlookLoginExtensionID}, true); err != nil {
		t.Fatal(err)
	}
	setup.Version = "0.0.1"
	if err := dao.Upsert(setup); err != nil {
		t.Fatal(err)
	}
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	got := m.ProfileExtensionLoadPaths(&Profile{ProfileId: "manual"})
	want := []string{outlook.InstallDir, setup.InstallDir}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("manual loads %v, want %v", got, want)
	}
}

func TestSyncBuiltinExtensionsUpdatesOpenAIAPIKeysDescription(t *testing.T) {
	manager := newIsolationManager(t)
	old := Extension{
		ExtensionID: OpenAIAPIKeysExtensionID,
		Name:        "OpenAI API Keys",
		Version:     "1.0.0",
		Description: "创建有效期为一天的 OpenAI API Key。",
		SourceURL:   "builtin://openai-api-keys",
		InstallDir:  manager.ResolveRelativePath(filepath.Join("data", "extensions", OpenAIAPIKeysExtensionID)),
		InstallMode: ExtensionInstallModePersistent,
	}
	if err := manager.ExtensionDAO.Upsert(old); err != nil {
		t.Fatal(err)
	}
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	updated, err := manager.ExtensionDAO.Get(old.ExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Description string `json:"description"`
	}
	if err := json.Unmarshal([]byte(updated.ManifestJSON), &manifest); err != nil {
		t.Fatal(err)
	}
	if updated.Description == old.Description || updated.Description != manifest.Description {
		t.Fatalf("updated description = %q, want %q", updated.Description, manifest.Description)
	}
	if updated.Enabled || updated.DefaultInstall {
		t.Fatal("updating the built-in extension changed the user's install settings")
	}
}

func TestBuiltinExtensionDefaultsAndProfileOverrides(t *testing.T) {
	m := newIsolationManager(t)
	dao := m.ExtensionDAO
	// First install adds Analytics to both kinds of existing explicit selection.
	if _, err := dao.SetProfileSettings("empty", nil, true); err != nil {
		t.Fatal(err)
	}
	if _, err := dao.SetProfileSettings("configured", []string{OutlookLoginExtensionID}, true); err != nil {
		t.Fatal(err)
	}
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	gpt, err := dao.Get(KeyPouchGPTExtensionID)
	if err != nil || !gpt.Enabled || !gpt.DefaultInstall || gpt.Name != "登录 GPT" {
		t.Fatalf("unexpected built-in GPT extension: %+v, %v", gpt, err)
	}
	mofa, err := dao.Get(MofaImportExtensionID)
	if err != nil || !mofa.Enabled || !mofa.DefaultInstall || mofa.Name != "导入到 MOFA" {
		t.Fatalf("unexpected built-in MOFA extension: %+v, %v", mofa, err)
	}
	apiKeys, err := dao.Get(OpenAIAPIKeysExtensionID)
	if err != nil || !apiKeys.Enabled || !apiKeys.DefaultInstall || apiKeys.Name != "OpenAI API Keys" {
		t.Fatalf("unexpected built-in OpenAI API Keys extension: %+v, %v", apiKeys, err)
	}
	analytics, err := dao.Get(OpenAIAnalyticsExtensionID)
	if err != nil || !analytics.Enabled || !analytics.DefaultInstall || analytics.SourceURL != "builtin://openai-analytics" {
		t.Fatalf("unexpected built-in OpenAI Analytics extension: %+v, %v", analytics, err)
	}
	if runtimeID, err := UnpackedExtensionID(analytics.InstallDir); err != nil || runtimeID != OpenAIAnalyticsExtensionID {
		t.Fatalf("OpenAI Analytics extension ID = %q, %v", runtimeID, err)
	}
	outlook, err := dao.Get(OutlookLoginExtensionID)
	if err != nil || !outlook.Enabled || !outlook.DefaultInstall || outlook.Name != "Outlook 登录" || outlook.SourceURL != "builtin://outlook-login" {
		t.Fatalf("unexpected built-in Outlook extension: %+v, %v", outlook, err)
	}
	rebind, err := dao.Get(ChatGPTRebindExtensionID)
	if err != nil || !rebind.Enabled || !rebind.DefaultInstall || rebind.Name != "换绑 Outlook" || rebind.SourceURL != "builtin://chatgpt-rebind" {
		t.Fatalf("unexpected built-in ChatGPT rebind extension: %+v, %v", rebind, err)
	}
	if runtimeID, err := UnpackedExtensionID(rebind.InstallDir); err != nil || runtimeID != ChatGPTRebindExtensionID {
		t.Fatalf("ChatGPT rebind extension ID = %q, %v", runtimeID, err)
	}
	setup, err := dao.Get(ChatGPTEmailSetupExtensionID)
	if err != nil || !setup.Enabled || !setup.DefaultInstall || setup.Name != "GPT 邮箱登录" || setup.SourceURL != "builtin://chatgpt-email-setup" {
		t.Fatalf("unexpected built-in ChatGPT email setup extension: %+v, %v", setup, err)
	}
	if runtimeID, err := UnpackedExtensionID(setup.InstallDir); err != nil || runtimeID != ChatGPTEmailSetupExtensionID {
		t.Fatalf("ChatGPT email setup extension ID = %q, %v", runtimeID, err)
	}
	if runtimeID, err := UnpackedExtensionID(outlook.InstallDir); err != nil || runtimeID != OutlookLoginExtensionID {
		t.Fatalf("Outlook extension ID = %q, %v", runtimeID, err)
	}
	manifestData, err := os.ReadFile(filepath.Join(outlook.InstallDir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(manifestData, &manifest); err != nil {
		t.Fatal(err)
	}
	if string(manifest["manifest_version"]) != "3" {
		t.Fatal("Outlook extension requires Manifest V3")
	}
	for field, want := range map[string][]string{
		"permissions":      {"scripting", "storage"},
		"host_permissions": {"https://outlook.live.com/*", "https://login.microsoftonline.com/*", "https://login.live.com/*"},
	} {
		var got []string
		if err := json.Unmarshal(manifest[field], &got); err != nil || !slices.Equal(got, want) {
			t.Errorf("Outlook extension %s = %v, want %v: %v", field, got, want, err)
		}
	}
	var scripts []map[string]any
	wantScripts := []map[string]any{{
		"matches": []any{"https://account.live.com/interrupt/credentialaction*"},
		"js":      []any{"recovery-settings.js", "recovery-return.js", "recovery-email.js"},
		"run_at":  "document_start",
	}}
	if err := json.Unmarshal(manifest["content_scripts"], &scripts); err != nil || !reflect.DeepEqual(scripts, wantScripts) {
		t.Errorf("Outlook extension content scripts = %v, want %v: %v", scripts, wantScripts, err)
	}
	for _, field := range []string{"optional_permissions", "optional_host_permissions", "externally_connectable", "web_accessible_resources"} {
		if _, present := manifest[field]; present {
			t.Errorf("unexpected Outlook extension manifest field %q", field)
		}
	}
	check := func(profile string, want ...string) {
		t.Helper()
		got := m.ProfileExtensionLoadPaths(&Profile{ProfileId: profile})
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Fatalf("%s loads %v, want %v", profile, got, want)
		}
	}
	check("inherit", gpt.InstallDir, mofa.InstallDir, apiKeys.InstallDir, outlook.InstallDir, rebind.InstallDir, analytics.InstallDir, setup.InstallDir)
	check("empty", analytics.InstallDir, setup.InstallDir)
	check("configured", outlook.InstallDir, analytics.InstallDir, setup.InstallDir)
	if _, err := dao.SetProfileSettings("empty", nil, true); err != nil {
		t.Fatal(err)
	}
	if _, err := dao.SetProfileSettings("explicit", []string{KeyPouchGPTExtensionID}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := dao.SetProfileSettings("explicit-outlook", []string{OutlookLoginExtensionID}, true); err != nil {
		t.Fatal(err)
	}
	if err := dao.SetDefaultInstall(KeyPouchGPTExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	check("inherit", mofa.InstallDir, apiKeys.InstallDir, outlook.InstallDir, rebind.InstallDir, analytics.InstallDir, setup.InstallDir)
	check("empty")
	check("explicit", gpt.InstallDir)
	if err := dao.SetEnabled(KeyPouchGPTExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := dao.SetDefaultInstall(OpenAIAPIKeysExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := dao.SetDefaultInstall(OutlookLoginExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := dao.SetDefaultInstall(ChatGPTRebindExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	check("inherit", mofa.InstallDir, analytics.InstallDir, setup.InstallDir)
	check("explicit")
	check("explicit-outlook", outlook.InstallDir)
}

func TestMofaSiteSurvivesBuiltinUpdate(t *testing.T) {
	dir := t.TempDir()
	if err := writeBuiltinExtensionFiles("builtinassets/mofa-import", dir); err != nil {
		t.Fatal(err)
	}
	site := filepath.Join(dir, "site.json")
	if got, err := os.ReadFile(site); err != nil || string(got) != "{\"site\":\"\"}\n" {
		t.Fatalf("initial site configuration = %q, %v", got, err)
	}
	configured := []byte(`{"site":"https://mofa.example.test"}`)
	if err := os.WriteFile(site, configured, 0600); err != nil {
		t.Fatal(err)
	}
	if err := writeBuiltinExtensionFiles("builtinassets/mofa-import", dir); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(site); err != nil || !slices.Equal(got, configured) {
		t.Fatalf("site configuration after reinstallation = %q, %v", got, err)
	}
}

func TestSyncRepairsIncompleteMofaAtTheInstalledVersion(t *testing.T) {
	manager := newIsolationManager(t)
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	extension, err := manager.ExtensionDAO.Get(MofaImportExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	site := filepath.Join(extension.InstallDir, "site.json")
	settings := []byte(`{"site":"https://mofa.example.test","bridgePort":12345}`)
	if err := os.WriteFile(site, settings, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := manager.ExtensionDAO.SetDefaultInstall(MofaImportExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(extension.InstallDir, "toolbar-v1-0-12.js")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extension.InstallDir, "toolbar-v1-0-11.js"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	if err := VerifyMofaImportFiles(extension.InstallDir); err != nil {
		t.Fatalf("extension still fails bridge verification: %v", err)
	}
	if got, err := os.ReadFile(site); err != nil || !slices.Equal(got, settings) {
		t.Fatalf("installation settings changed: %q, %v", got, err)
	}
	if repaired, err := manager.ExtensionDAO.Get(MofaImportExtensionID); err != nil || repaired.DefaultInstall {
		t.Fatalf("default install setting changed: %+v, %v", repaired, err)
	}
}
