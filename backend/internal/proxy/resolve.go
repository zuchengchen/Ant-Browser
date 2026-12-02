package proxy

import (
	"fmt"
	"strings"

	"ant-chrome/backend/internal/config"
)

func resolveProxyConfig(proxyConfig string, proxies []config.BrowserProxy, proxyId string) string {
	src := strings.TrimSpace(proxyConfig)
	if src != "" {
		return src
	}
	if proxyId == "" {
		return src
	}
	for _, item := range proxies {
		if strings.EqualFold(item.ProxyId, proxyId) {
			return strings.TrimSpace(item.ProxyConfig)
		}
	}
	return src
}

// ResolveSelectedProxyConfig checks the current catalog for an explicit node
// selection. The request can still use a custom configuration without an ID.
func ResolveSelectedProxyConfig(proxyConfig string, proxies []config.BrowserProxy, proxyId string) (string, error) {
	proxyId = strings.TrimSpace(proxyId)
	if proxyId == "" {
		return strings.TrimSpace(proxyConfig), nil
	}
	if proxyId == "__direct__" {
		return "direct://", nil
	}
	for _, item := range proxies {
		if !strings.EqualFold(strings.TrimSpace(item.ProxyId), proxyId) {
			continue
		}
		if src := strings.TrimSpace(item.ProxyConfig); src != "" {
			return src, nil
		}
		break
	}
	return "", fmt.Errorf("代理节点不存在或配置为空（%s）: %w", proxyId, ErrProxyConfigUnavailable)
}
