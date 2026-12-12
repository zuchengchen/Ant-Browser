package backend

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"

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

func restoredOpenAIStartPages(debugPort int) map[string]bool {
	seen := make(map[string]bool, 2)
	body, err := cdpGetEndpointBody(debugPort, "/json/list")
	var targets []cdpTarget
	if err == nil {
		err = json.Unmarshal(body, &targets)
	}
	if err != nil {
		logger.New("Browser").Warn("无法读取已恢复标签，继续打开启动页", logger.F("error", err))
		return seen
	}
	for _, target := range targets {
		if target.Type == "page" {
			if page := openAIStartPage(target.URL); page != "" {
				seen[page] = true
			}
		}
	}
	return seen
}
