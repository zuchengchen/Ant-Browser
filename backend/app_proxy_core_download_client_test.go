package backend

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/proxy"
)

func TestProxyDownloadRequiresExplicitSelectedNode(t *testing.T) {
	app := newVirtualGroupHealthTestApp(t)
	proxies := []BrowserProxy{
		{ProxyId: "auth", ProxyName: "Auth", ProxyConfig: "http://fixture:fixture@127.0.0.1:65535"},
		{ProxyId: "anytls", ProxyName: "AnyTLS", ProxyConfig: "anytls://fixture@127.0.0.1:65535"},
	}
	if err := app.SaveBrowserProxies(proxies); err != nil {
		t.Fatal(err)
	}
	var targetRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetRequests.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	for _, tc := range []struct {
		connector, proxyID, wantError string
	}{
		{config.BrowserConnectorXray, "missing", "代理节点不存在"},
		{config.BrowserConnectorXray, "auth", "xray 管理器未初始化"},
		{config.BrowserConnectorXray, "anytls", "sing-box 管理器未初始化"},
		{config.BrowserConnectorMihomo, "auth", "Mihomo 管理器未初始化"},
		{config.BrowserConnectorMihomo, "anytls", "Mihomo 管理器未初始化"},
	} {
		app.config.Browser.DefaultConnectorType = tc.connector
		// A stale caller snapshot must not override the selected node.
		client, release, _, err := app.unifiedProxyCoreHTTPClientForProxyID(context.Background(), time.Second, "direct://", tc.proxyID)
		if release != nil {
			release()
		}
		if client != nil || err == nil || !strings.Contains(err.Error(), tc.wantError) {
			t.Fatalf("connector=%s node=%s, client=%v err=%v, want %q", tc.connector, tc.proxyID, client, err, tc.wantError)
		}
		if tc.proxyID == "missing" && !errors.Is(err, proxy.ErrProxyConfigUnavailable) {
			t.Fatalf("unknown node error = %v", err)
		}
	}
	if targetRequests.Load() != 0 {
		t.Fatalf("unexpected direct hits: %d", targetRequests.Load())
	}
	client, release, _, err := app.unifiedProxyCoreHTTPClientForProxyID(context.Background(), time.Second, "", "__direct__")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	resp, err := client.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent || targetRequests.Load() != 1 {
		t.Fatalf("explicit direct hits=%d status=%d", targetRequests.Load(), resp.StatusCode)
	}
}

func TestProxyDownloadAcceptsPoolIDAndLegacyCustomConfig(t *testing.T) {
	app := newVirtualGroupHealthTestApp(t)
	node := BrowserProxy{ProxyId: "proxy-node", ProxyName: "Node", ProxyConfig: "http://fixture:fixture@127.0.0.1:65535"}
	if err := app.SaveBrowserProxies([]BrowserProxy{node}); err != nil {
		t.Fatal(err)
	}
	for _, selector := range []string{"proxy-node", "proxy-id:proxy-node", node.ProxyConfig, "type: anytls\nserver: example.test\nport: 443\npassword: test"} {
		client, _, _, err := app.unifiedProxyCoreHTTPClient(context.Background(), time.Second, selector)
		if client != nil || err == nil || !strings.Contains(err.Error(), "管理器未初始化") {
			t.Fatalf("proxy input %q: client=%v err=%v", selector, client, err)
		}
	}
	for _, selector := range []string{"missing-node", "proxy-id:"} {
		if _, _, _, err := app.unifiedProxyCoreHTTPClient(context.Background(), time.Second, selector); !errors.Is(err, proxy.ErrProxyConfigUnavailable) {
			t.Fatalf("missing node input %q err=%v", selector, err)
		}
	}
}

func TestDownloadAPIsRejectStaleProxySelection(t *testing.T) {
	app := newVirtualGroupHealthTestApp(t)
	const selection = "proxy-id:deleted:node"
	info := app.BrowserProxyCoreDownloadInfo(ProxyCoreDownloadRequest{
		Core: "xray", GOOS: "linux", GOARCH: "amd64", ProxyConfig: selection,
	})
	if info.ReleaseURL != "" || info.DownloadURL != "" || !strings.Contains(info.Message, "deleted:node") {
		t.Fatalf("invalid selected node returned download information: %+v", info)
	}
	_, err := app.BrowserExtensionLookupWithProxy(BrowserExtensionWebStoreRequest{
		Query: strings.Repeat("a", 32), UseProxy: true, ProxyConfig: selection,
	})
	if !errors.Is(err, proxy.ErrProxyConfigUnavailable) || !strings.Contains(err.Error(), "deleted:node") {
		t.Fatalf("extension lookup with invalid selected node: %v", err)
	}
}
