package backend

import (
	"ant-chrome/backend/internal/proxy"
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
)

func (a *App) unifiedProxyCoreHTTPClient(ctx context.Context, timeout time.Duration, proxyConfig string) (*http.Client, func(), string, error) {
	value := strings.TrimSpace(proxyConfig)
	if id, encoded := strings.CutPrefix(value, "proxy-id:"); encoded {
		if strings.TrimSpace(id) == "" {
			return nil, nil, "", fmt.Errorf("所选代理节点 ID 为空: %w", proxy.ErrProxyConfigUnavailable)
		}
		return a.unifiedProxyCoreHTTPClientForProxyID(ctx, timeout, "", id)
	}
	// Legacy callers send URLs or Clash YAML. A bare identifier has neither
	// their syntax nor spaces and is interpreted as a selected pool node.
	if value != "" && value != "__direct__" && !strings.Contains(value, ":") && !strings.ContainsFunc(value, unicode.IsSpace) {
		return a.unifiedProxyCoreHTTPClientForProxyID(ctx, timeout, "", value)
	}
	return a.unifiedProxyCoreHTTPClientForProxyID(ctx, timeout, value, "")
}

func (a *App) unifiedProxyCoreHTTPClientForProxyID(ctx context.Context, timeout time.Duration, proxyConfig string, proxyID string) (*http.Client, func(), string, error) {
	if a == nil {
		return nil, nil, "", fmt.Errorf("应用实例为空")
	}
	rawProxyConfig := strings.TrimSpace(proxyConfig)
	rawProxyID := strings.TrimSpace(proxyID)
	if rawProxyID == "__direct__" || rawProxyID == "" && (rawProxyConfig == "" || rawProxyConfig == "__direct__" || strings.EqualFold(rawProxyConfig, "direct://")) {
		client := &http.Client{Timeout: timeout, Transport: proxyCoreDirectTransport()}
		return client, client.CloseIdleConnections, "直连", nil
	}

	var proxies []BrowserProxy
	if a.browserMgr != nil {
		var err error
		proxies, err = a.BrowserProxyList()
		if err != nil {
			return nil, nil, "", err
		}
	} else {
		proxies = a.proxyConfigFallback()
	}
	if rawProxyID != "" {
		var err error
		rawProxyConfig, err = proxy.ResolveSelectedProxyConfig("", proxies, rawProxyID)
		if err != nil {
			return nil, nil, "", err
		}
	}
	if parsed, err := url.Parse(rawProxyConfig); err == nil && isBadLocalHTTPSProxy(parsed) {
		return nil, nil, "", fmt.Errorf("下载代理不能填 %s，127.0.0.1:443 通常不是本机代理端口；请改成真实代理端口，如 socks5://127.0.0.1:7890，或留空直连", parsed.Host)
	}
	client, release, err := proxy.AcquireProxyHTTPClient(ctx, rawProxyConfig, rawProxyID, proxies, a.xrayMgr, a.singboxMgr, a.clashMgr, a.mieruMgr, a.defaultProxyConnectorType(), timeout)
	if err != nil {
		return nil, nil, "", err
	}
	return client, release, "统一代理连接链路", nil
}
