package backend

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/logger"
)

// 只在升级时应用一次，之后用户仍可在内核或实例设置中调整启动行为。
// 此时旧配置里的实例已经迁入 SQLite，管理器还未加载实例缓存。
func (a *App) migrateBrowserStartupDefaults(db *sql.DB) error {
	next := *a.config
	b := &next.Browser
	if b.StartupDefaultsVersion >= config.BrowserStartupDefaultsVersion {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`UPDATE browser_profiles SET restore_last_session = ''
		WHERE lower(trim(restore_last_session)) IN ('disabled','disable','off','false')`); err != nil {
		return err
	}
	b.RestoreLastSession = true
	b.Profiles = slices.Clone(b.Profiles)
	for i := range b.Profiles {
		if browser.NormalizeRestoreLastSessionMode(b.Profiles[i].RestoreLastSession) == browser.RestoreLastSessionDisabled {
			b.Profiles[i].RestoreLastSession = browser.RestoreLastSessionFollow
		}
	}
	b.DefaultStartURLs = appendOpenAIStartPages(slices.Clone(b.DefaultStartURLs), config.DefaultBrowserStartURLs())
	b.StartupDefaultsVersion = config.BrowserStartupDefaultsVersion
	path := a.resolveAppPath("config.yaml")
	if err := next.Save(path); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		// 写库失败时也要退回配置版本，以便下次启动重试。
		return errors.Join(err, a.config.Save(path))
	}
	a.config.Browser = next.Browser
	return nil
}

func appendOpenAIStartPages(targets, defaults []string) []string {
	for _, address := range defaults {
		if (address == config.ChatGPTHelpURL || address == config.OpenAIAnalyticsURL) && !slices.Contains(targets, address) {
			targets = append(targets, address)
		}
	}
	return targets
}

// Chromium 可能恢复带筛选参数的统计页，或恢复平台跳转后的用量页和登录页。
// 只把这两个启动页的已知地址视为等价，其他启动 URL 仍按原配置打开。
func openAIStartPage(address string) string {
	u, err := url.Parse(strings.TrimSpace(address))
	if err != nil || u.Scheme != "https" || u.User != nil {
		return ""
	}
	if strings.EqualFold(u.Host, "platform.openai.com") && strings.TrimSuffix(u.EscapedPath(), "/") == "/login" {
		next, err := u.Parse(u.Query().Get("next"))
		if err != nil || next.Scheme != "https" || !strings.EqualFold(next.Host, u.Host) || next.User != nil {
			return ""
		}
		u = next
	}
	switch "https://" + strings.ToLower(u.Host) + strings.TrimSuffix(u.EscapedPath(), "/") {
	case config.ChatGPTHelpURL:
		return config.ChatGPTHelpURL
	case config.OpenAIAnalyticsURL, "https://platform.openai.com/settings/organization/usage":
		return config.OpenAIAnalyticsURL
	}
	return ""
}

func isBlankStartupPage(address string) bool {
	switch address {
	case "about:blank", "chrome://newtab/", "chrome://new-tab-page/", "chrome://new-tab-page-third-party/":
		return true
	}
	return false
}

// 在原标签自己的连接上复查历史和当前地址。新标签在标签列表中显示为
// chrome://newtab/，历史条目则可能指向内核对应的内部新标签页。
func closeBlankStartupPage(tab chatGPTPageTarget) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	call, disconnect, err := chatGPTCDP(ctx, tab)
	if err != nil {
		return
	}
	defer disconnect()
	history, err := call("Page.getNavigationHistory", nil)
	entries, _ := history["entries"].([]any)
	if err != nil || len(entries) != 1 {
		return
	}
	entry, _ := entries[0].(map[string]any)
	address, _ := entry["url"].(string)
	if !isBlankStartupPage(address) || (address == "about:blank") != (tab.URL == "about:blank") {
		return
	}
	result, err := call("Target.getTargetInfo", nil)
	info, _ := result["targetInfo"].(map[string]any)
	if err != nil || info["targetId"] != tab.ID || info["type"] != "page" || info["url"] != tab.URL ||
		info["openerId"] != nil || info["subtype"] != nil {
		return
	}
	_, _ = call("Page.close", nil)
}

func restoredOpenAIStartPages(debugPort int) (map[string]bool, chatGPTPageTarget) {
	seen := make(map[string]bool, 2)
	var blank chatGPTPageTarget
	body, err := cdpGetEndpointBody(debugPort, "/json/list")
	var targets []chatGPTPageTarget
	if err == nil {
		err = json.Unmarshal(body, &targets)
	}
	if err != nil {
		logger.New("Browser").Warn("无法读取已恢复标签，继续打开启动页", logger.F("error", err))
		return seen, blank
	}
	for _, target := range targets {
		if target.Type != "page" {
			continue
		}
		if page := openAIStartPage(target.URL); page != "" {
			seen[page] = true
		} else if blank.Socket == "" && target.ID != "" && isBlankStartupPage(target.URL) {
			blank = target
		}
	}
	return seen, blank
}
