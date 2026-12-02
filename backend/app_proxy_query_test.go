package backend

import (
	"strings"
	"testing"
)

func TestResolveProxyConfigForAppPrefersExplicitConfig(t *testing.T) {
	proxyID := "proxy-1"
	got := resolveProxyConfigForApp(
		"http://temporary.example.com:8080",
		[]BrowserProxy{{ProxyId: proxyID, ProxyConfig: "http://saved.example.com:8080"}},
		proxyID,
	)
	if got != "http://temporary.example.com:8080" {
		t.Fatalf("resolveProxyConfigForApp = %q, want explicit config", got)
	}
}

func TestWarmupRejectsDeletedSelectedProxyWithDirectSnapshot(t *testing.T) {
	app := newVirtualGroupHealthTestApp(t)
	result := app.BrowserProxyWarmupBridgeWithConfig("deleted", "direct://")
	if result.Ok || !strings.Contains(result.Error, "代理节点不存在") {
		t.Fatalf("warmup = %+v", result)
	}
}
