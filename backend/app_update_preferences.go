package backend

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type AppUpdatePreferences struct {
	ProxyConfig string `json:"proxyConfig"`
	ProxyID     string `json:"proxyId"`
	Channel     string `json:"channel"`
}

func (a *App) GetAppUpdatePreferences() AppUpdatePreferences {
	preferences := AppUpdatePreferences{Channel: UpdateChannelStable}
	if a == nil || a.config == nil {
		return preferences
	}
	preferences.ProxyConfig = strings.TrimSpace(a.config.Update.Proxy)
	data, err := os.ReadFile(a.updateDataPath("updates", "preferences.json"))
	if err != nil {
		return preferences
	}
	var saved AppUpdatePreferences
	if json.Unmarshal(data, &saved) == nil {
		saved.Channel = normalizeUpdateChannel(saved.Channel)
		return saved
	}
	return preferences
}

func (a *App) SaveAppUpdatePreferences(proxyConfig, proxyID, channel string) error {
	if !a.updateEnabled() {
		return fmt.Errorf("更新检查已关闭")
	}
	preferences := AppUpdatePreferences{
		ProxyConfig: strings.TrimSpace(proxyConfig),
		ProxyID:     strings.TrimSpace(proxyID),
		Channel:     normalizeUpdateChannel(channel),
	}
	if preferences.ProxyID != "" {
		// 每次检查都以代理池中的当前节点配置为准。
		preferences.ProxyConfig = ""
	}
	a.updateMu.Lock()
	defer a.updateMu.Unlock()
	if preferences == a.GetAppUpdatePreferences() {
		return nil
	}
	return writeUpdateState(a.updateDataPath("updates", "preferences.json"), preferences)
}

func writeUpdateState(path string, value any) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	temp, err := os.CreateTemp(dir, ".update-state-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	encodeErr := json.NewEncoder(temp).Encode(value)
	closeErr := temp.Close()
	if encodeErr != nil {
		return encodeErr
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(temp.Name(), path)
}
