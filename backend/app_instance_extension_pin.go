package backend

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/logger"
)

// Apply the initial toolbar choice once per Chromium profile and extension
// origin. Keeping the marker beside the list in the same Preferences write
// means a later manual unpin remains the user's choice, except a front pin
// is moved first on later launches for every instance that still loads it.
func (a *App) prepareGPTToolbarPin(userDataDir string, args, extensionPaths []string) error {
	return a.prepareBuiltinToolbarPin(userDataDir, args, extensionPaths, keyPouchExtensionDirectory, "ant_gpt_toolbar_pin_default", false)
}

func (a *App) prepareMofaToolbarPin(userDataDir string, args, extensionPaths []string) error {
	return a.prepareBuiltinToolbarPin(userDataDir, args, extensionPaths, mofaExtensionDirectory, "ant_mofa_toolbar_pin_default", false)
}

func (a *App) prepareOpenAIAPIKeysToolbarPin(userDataDir string, args, extensionPaths []string) error {
	directory := filepath.Join("extensions", browser.OpenAIAPIKeysExtensionID)
	return a.prepareBuiltinToolbarPin(userDataDir, args, extensionPaths, directory, "ant_openai_api_keys_toolbar_pin_default", false)
}

func (a *App) prepareChatGPTRebindToolbarPin(userDataDir string, args, extensionPaths []string) error {
	directory := filepath.Join("extensions", browser.ChatGPTRebindExtensionID)
	return a.prepareBuiltinToolbarPin(userDataDir, args, extensionPaths, directory, "ant_chatgpt_rebind_toolbar_pin_default", true)
}

func (a *App) prepareChatGPTEmailSetupToolbarPin(userDataDir string, args, extensionPaths []string) error {
	directory := filepath.Join("extensions", browser.ChatGPTEmailSetupExtensionID)
	return a.prepareBuiltinToolbarPin(userDataDir, args, extensionPaths, directory, "ant_chatgpt_email_setup_toolbar_pin_default", false)
}

func (a *App) applyChatGPTRebindToolbarPinToAllProfiles() {
	if a == nil || a.browserMgr == nil {
		return
	}
	m := a.browserMgr
	m.InitData()
	type item struct {
		id, userDataDir string
		args, paths     []string
	}
	m.Mutex.Lock()
	items := make([]item, 0, len(m.Profiles))
	for _, p := range m.Profiles {
		if p == nil || p.DeletedAt != "" || p.Running {
			continue
		}
		args := append([]string{}, p.LastLaunchArgs...)
		if len(args) == 0 {
			args = append([]string{}, p.LaunchArgs...)
		}
		items = append(items, item{
			id:          p.ProfileId,
			userDataDir: m.ResolveUserDataDir(p),
			args:        args,
			paths:       m.ProfileExtensionLoadPaths(p),
		})
	}
	m.Mutex.Unlock()
	log := logger.New("Extension")
	updated := 0
	for _, it := range items {
		if err := a.prepareChatGPTRebindToolbarPin(it.userDataDir, it.args, it.paths); err != nil {
			log.Warn("未能把「换绑 Outlook」固定到工具栏第一位",
				logger.F("profile_id", it.id),
				logger.F("error", err.Error()))
			continue
		}
		updated++
	}
	if updated > 0 {
		log.Info("已把「换绑 Outlook」固定到工具栏第一位", logger.F("count", updated))
	}
}

func (a *App) prepareBuiltinToolbarPin(userDataDir string, args, extensionPaths []string, directory, marker string, front bool) error {
	builtin := a.resolveAppPath(filepath.Join("data", directory))
	for _, path := range extensionPaths {
		if !sameGPTDirectory(path, builtin) {
			continue
		}
		id, err := browser.UnpackedExtensionID(path)
		if err != nil {
			return err
		}
		profile, err := browserToolbarProfileDir(userDataDir, args)
		if err != nil {
			return err
		}
		return updateBrowserPreferences(profile, func(prefs map[string]json.RawMessage) (bool, error) {
			changed, err := setBuiltinToolbarPinDefault(prefs, id, marker, front)
			if err != nil {
				return false, err
			}
			createSentinel, err := needsGPTFirstRunSentinel(userDataDir, profile, args)
			if err != nil || (!changed && !createSentinel) {
				return false, err
			}
			// Recheck before a first write: some fixed-port processes have no
			// DevToolsActivePort file, or survived orphan cleanup.
			processes, err := findBrowserUserDataProcesses(userDataDir)
			if err != nil {
				return false, err
			}
			if len(processes) > 0 {
				return false, errors.New("实例仍在运行")
			}
			if createSentinel {
				if err := os.MkdirAll(userDataDir, 0700); err != nil {
					return false, err
				}
				file, err := os.OpenFile(filepath.Join(userDataDir, "First Run"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
				if err == nil {
					err = file.Close()
				}
				if err != nil && !os.IsExist(err) {
					return false, err
				}
			}
			return changed, nil
		})
	}
	return nil
}

// Chromium's first-run importer replaces Default/Preferences wholesale, even
// when Ant already prepared it. An empty "First Run" is Chromium's own per-user
// data directory sentinel. --no-first-run does not write the sentinel itself;
// a later launch without that switch must preserve the prepared preferences.
func needsGPTFirstRunSentinel(userDataDir, profile string, args []string) (bool, error) {
	if !sameGPTDirectory(profile, filepath.Join(userDataDir, "Default")) {
		return false, nil
	}
	if browserArgWithKey(args, "--force-first-run") != "" {
		return false, errors.New("显式指定了 --force-first-run，Chromium 可以重置默认资料的工具栏设置")
	}
	_, err := os.Stat(filepath.Join(userDataDir, "First Run"))
	if os.IsNotExist(err) {
		return true, nil
	}
	return false, err
}

func browserToolbarProfileDir(userDataDir string, args []string) (string, error) {
	name := processCommandLineFlagValue(args, "--profile-directory")
	if name == "" {
		var state struct {
			Profile struct {
				LastUsed string `json:"last_used"`
			} `json:"profile"`
		}
		data, err := os.ReadFile(filepath.Join(userDataDir, "Local State"))
		if err == nil {
			if err := json.Unmarshal(data, &state); err != nil {
				return "", err
			}
			name = state.Profile.LastUsed
		} else if !os.IsNotExist(err) {
			return "", err
		}
	}
	if name == "" {
		name = "Default"
	}
	if name == "." || !filepath.IsLocal(name) || strings.ContainsAny(name, `/\`) {
		return "", errors.New("无效的 Chromium 实例子目录")
	}
	return filepath.Join(userDataDir, name), nil
}

func setBuiltinToolbarPinDefault(prefs map[string]json.RawMessage, id, marker string, front bool) (bool, error) {
	var previous string
	if value, ok := prefs[marker]; ok {
		if err := json.Unmarshal(value, &previous); err != nil {
			return false, err
		}
		if previous == id && !front {
			return false, nil
		}
	}
	extensions := map[string]json.RawMessage{}
	if value, ok := prefs["extensions"]; ok {
		if err := json.Unmarshal(value, &extensions); err != nil || extensions == nil {
			return false, errors.New("Chromium 扩展偏好格式无效")
		}
	}
	pins := []string{}
	if value, ok := extensions["pinned_extensions"]; ok {
		if err := json.Unmarshal(value, &pins); err != nil || pins == nil {
			return false, errors.New("Chromium 工具栏固定列表格式无效")
		}
	}
	contained := slices.Contains(pins, id)
	oldIndex := slices.Index(pins, previous)
	if front {
		if previous != "" && previous != id && !contained && oldIndex < 0 {
			prefs[marker], _ = json.Marshal(id)
			return true, nil
		}
		next := make([]string, 0, len(pins)+1)
		next = append(next, id)
		for _, pin := range pins {
			if pin == id || pin == previous {
				continue
			}
			next = append(next, pin)
		}
		if previous == id && slices.Equal(next, pins) {
			return false, nil
		}
		prefs[marker], _ = json.Marshal(id)
		extensions["pinned_extensions"], _ = json.Marshal(next)
		prefs["extensions"], _ = json.Marshal(extensions)
		return true, nil
	}
	// A profile package can be opened from a different Ant installation.
	// Move this extension's existing pin in place, or keep its prior unpin.
	prefs[marker], _ = json.Marshal(id)
	switch {
	case previous != "" && oldIndex >= 0 && contained:
		pins = slices.Delete(pins, oldIndex, oldIndex+1)
	case previous != "" && oldIndex >= 0:
		pins[oldIndex] = id
	case previous == "" && !contained:
		pins = append(pins, id)
	default:
		return true, nil
	}
	extensions["pinned_extensions"], _ = json.Marshal(pins)
	prefs["extensions"], _ = json.Marshal(extensions)
	return true, nil
}
