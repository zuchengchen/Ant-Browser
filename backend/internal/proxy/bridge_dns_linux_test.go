//go:build linux && linuxperf

package proxy

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/testutil"

	"golang.org/x/net/dns/dnsmessage"
)

func TestBridgeSubscriptionDNSLocalKernels(t *testing.T) {
	root := t.TempDir()
	cfg := config.DefaultConfig()
	cfg.Browser.UserDataRoot = filepath.Join(root, "data")
	cfg.Browser.XrayBinaryPath = testutil.CopyBundledRuntime(t, "xray")
	cfg.Browser.SingBoxBinaryPath = testutil.CopyBundledRuntime(t, "sing-box")
	cfg.Browser.ClashBinaryPath = linuxPerfCopyRuntime(t, os.Getenv("LINUXPERF_MIHOMO_BINARY"), "mihomo")
	t.Setenv("XRAY_BINARY_PATH", cfg.Browser.XrayBinaryPath)
	t.Setenv("SINGBOX_BINARY_PATH", cfg.Browser.SingBoxBinaryPath)

	const payload = `{"ip":"192.0.2.42"}`
	var requests atomic.Int64
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, payload)
	}))
	defer target.Close()

	const nodeHost = "bridge-node.test"
	authProxy := linuxPerfAuthHTTPProxy(t, strings.TrimPrefix(target.URL, "http://"))
	authProxy = strings.Replace(authProxy, "127.0.0.1:", nodeHost+":", 1)
	cert, key, ca := linuxPerfTLS(t, root)
	t.Setenv("SSL_CERT_FILE", ca)
	t.Setenv("SSL_CERT_DIR", t.TempDir())
	anyTLSPort := linuxPerfAnyTLSServer(t, cfg.Browser.SingBoxBinaryPath, root, cert, key)
	anyTLSProxy := fmt.Sprintf("anytls://linux-perf-password@%s:%d?sni=localhost", nodeHost, anyTLSPort)

	xray := NewXrayManager(cfg, root)
	t.Cleanup(xray.StopAll)
	singbox := NewSingBoxManager(cfg, root)
	t.Cleanup(singbox.StopAll)
	mihomo := NewClashManager(cfg, root)
	t.Cleanup(mihomo.StopAll)
	for _, tc := range []struct {
		engine, connector, source string
	}{
		{ProxyKernelXray, config.BrowserConnectorXray, authProxy},
		{ProxyKernelSingBox, config.BrowserConnectorXray, anyTLSProxy},
		{ProxyKernelMihomo, config.BrowserConnectorMihomo, authProxy},
	} {
		t.Run(tc.engine, func(t *testing.T) {
			dns, goodQueries := bridgeLoopbackDNS(t, nodeHost, [4]byte{127, 0, 0, 1})
			badDNS, badQueries := bridgeLoopbackDNS(t, nodeHost, [4]byte{127, 0, 0, 2})
			proxies := []config.BrowserProxy{{
				ProxyId: "node", ProxyConfig: tc.source,
				DnsServers: "dns:\n  proxy-server-nameserver:\n    - " + dns,
			}}
			options := BuildDiagnosticOptions{XrayMgr: xray, SingBoxMgr: singbox, ClashMgr: mihomo, Config: cfg, ConnectorType: tc.connector}
			acquire := func(id, raw string) (*http.Client, func(), error) {
				return AcquireProxyHTTPClient(context.Background(), raw, id, proxies, xray, singbox, mihomo, nil, tc.connector, 4*time.Second)
			}

			initialRequests := requests.Load()
			client, release, err := acquire("node", "")
			if err != nil {
				t.Fatal(err)
			}
			defer release()
			response, err := client.Get(target.URL)
			if err != nil {
				t.Fatal(err)
			}
			body, readErr := io.ReadAll(response.Body)
			response.Body.Close()
			if readErr != nil || response.StatusCode != http.StatusOK || string(body) != payload {
				t.Fatalf("through %s status=%d body=%q read=%v", tc.engine, response.StatusCode, body, readErr)
			}
			original := BuildProxyDiagnostic("", proxies, "node", options)
			if !original.Ok || original.Engine != tc.engine || !original.Runtime.BridgeAlive || goodQueries.Load() == 0 {
				t.Fatalf("resolved node did not use %s and loopback DNS: diagnostic=%+v dns=%d", tc.engine, original, goodQueries.Load())
			}
			if generated, err := os.ReadFile(original.Runtime.ConfigPath); err != nil || !strings.Contains(string(generated), bridgeDNSPort(t, dns)) {
				t.Fatalf("generated %s config missing subscription resolver: %v", tc.engine, err)
			}

			page := ProbeBrowserPageConnectivityWithConnector("node", proxies, xray, singbox, mihomo, nil, tc.connector, &BrowserPageProbeConfig{
				URLs: []string{target.URL}, Concurrency: 1, Timeout: 4 * time.Second,
			})
			if !page.Ok || page.Completed != 1 {
				t.Fatalf("page connectivity = %+v", page)
			}
			speed := SpeedTestWithConnector("node", proxies, xray, singbox, mihomo, nil, tc.connector, &SpeedTestConfig{
				URLs: []string{target.URL}, Timeout: 4 * time.Second, TCPTimeout: 4 * time.Second,
			})
			if !speed.Ok || speed.Engine != tc.engine {
				t.Fatalf("speed test = %+v", speed)
			}
			ip, err := FetchIPHealthInfo("node", proxies, xray, singbox, mihomo, nil, tc.connector, &IPHealthConfig{URL: target.URL, Timeout: 4 * time.Second})
			if err != nil || ip["ip"] != "192.0.2.42" {
				t.Fatalf("IP health = %+v, %v", ip, err)
			}

			unlock := config.LockConfigWrite()
			cfg.Browser.BridgeCustomDNS = badDNS
			unlock()
			defer func() {
				unlock := config.LockConfigWrite()
				cfg.Browser.BridgeCustomDNS = ""
				unlock()
			}()
			changedClient, releaseChanged, err := acquire("node", "")
			if err != nil {
				t.Fatal(err)
			}
			defer releaseChanged()
			changed := BuildProxyDiagnostic("", proxies, "node", options)
			if !changed.Ok || changed.Engine != tc.engine || !changed.Runtime.BridgeAlive || original.NodeKey == changed.NodeKey {
				t.Fatalf("changed DNS did not open a new %s bridge: before=%q after=%+v", tc.engine, original.NodeKey, changed)
			}
			if generated, err := os.ReadFile(changed.Runtime.ConfigPath); err != nil || !strings.Contains(string(generated), bridgeDNSPort(t, badDNS)) {
				t.Fatalf("generated %s config missing override resolver: %v", tc.engine, err)
			}
			failedResponse, requestErr := changedClient.Get(target.URL)
			if failedResponse != nil {
				failedResponse.Body.Close()
				if failedResponse.StatusCode < 500 {
					t.Fatalf("request succeeded with an unreachable address from the override DNS: %s", failedResponse.Status)
				}
			}
			if badQueries.Load() == 0 {
				t.Fatalf("request failed without using override DNS: %v", requestErr)
			}

			if _, _, err := acquire("missing", "direct://"); err == nil || !strings.Contains(err.Error(), "代理节点不存在") {
				t.Fatalf("missing selected node fell through to direct: %v", err)
			}
			proxies[0].PreferredKernel = ProxyKernelMihomo
			if tc.connector == config.BrowserConnectorMihomo {
				proxies[0].PreferredKernel = ProxyKernelXray
			}
			if _, _, err := acquire("node", ""); err == nil || !strings.Contains(err.Error(), "不属于当前") {
				t.Fatalf("cross-stack node preference was not rejected: %v", err)
			}
			if got := requests.Load() - initialRequests; got != 5 {
				t.Fatalf("local target received %d requests, want 5", got)
			}
			t.Logf("kernel=%s connector=%s target_status=%d successful_requests=5 subscription_dns_queries=%d override_dns_queries=%d bridge_rebuilt=true fallback_rejected=true",
				tc.engine, tc.connector, response.StatusCode, goodQueries.Load(), badQueries.Load())
		})
	}
}

func bridgeLoopbackDNS(t *testing.T, domain string, ip [4]byte) (string, *atomic.Int64) {
	t.Helper()
	socket, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var queries atomic.Int64
	done := make(chan struct{})
	t.Cleanup(func() {
		socket.Close()
		<-done
	})
	go func() {
		defer close(done)
		buffer := make([]byte, 4096)
		for {
			size, from, err := socket.ReadFrom(buffer)
			if err != nil {
				return
			}
			var request dnsmessage.Message
			if err := request.Unpack(buffer[:size]); err != nil || len(request.Questions) != 1 {
				continue
			}
			question := request.Questions[0]
			response := dnsmessage.Message{
				Header:    dnsmessage.Header{ID: request.ID, Response: true, RecursionAvailable: true},
				Questions: request.Questions,
			}
			if question.Name.String() == domain+"." {
				queries.Add(1)
				if question.Type == dnsmessage.TypeA {
					response.Answers = []dnsmessage.Resource{{
						Header: dnsmessage.ResourceHeader{Name: question.Name, Type: question.Type, Class: question.Class, TTL: 1},
						Body:   &dnsmessage.AResource{A: ip},
					}}
				}
			} else {
				response.Header.RCode = dnsmessage.RCodeNameError
			}
			if payload, err := response.Pack(); err == nil {
				_, _ = socket.WriteTo(payload, from)
			}
		}
	}()
	return socket.LocalAddr().String(), &queries
}

func bridgeDNSPort(t *testing.T, address string) string {
	t.Helper()
	_, port, err := net.SplitHostPort(address)
	if _, parseErr := strconv.Atoi(port); err != nil || parseErr != nil {
		t.Fatalf("invalid DNS fixture port %q: %v %v", address, err, parseErr)
	}
	return port
}
