package proxy

import (
	"ant-chrome/backend/internal/apppath"
	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/fsutil"
	"ant-chrome/backend/internal/logger"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

const mihomoBridgeIdleTTL = 45 * time.Second

type MihomoNodeBridge struct {
	NodeKey        string
	Port           int
	ControllerPort int
	Cmd            *exec.Cmd
	Pid            int
	ConfigPath     string
	Running        bool
	RefCount       int
	LastUsedAt     time.Time
	ExitDone       chan struct{}
	ExitErr        error
	idleTimer      *time.Timer // 仅零引用预热时有效，由 ClashManager.mu 保护
}

func (bridge *MihomoNodeBridge) cancelIdleTimerLocked() {
	if bridge.idleTimer != nil {
		bridge.idleTimer.Stop()
		bridge.idleTimer = nil
	}
}

func (bridge *MihomoNodeBridge) markStoppedLocked() {
	bridge.Running = false
	bridge.cancelIdleTimerLocked()
}

func (m *ClashManager) touchMihomoNodeBridgeLocked(key string, bridge *MihomoNodeBridge) {
	bridge.LastUsedAt = time.Now()
	if bridge.RefCount > 0 || !bridge.Running {
		bridge.cancelIdleTimerLocked()
		return
	}
	if bridge.idleTimer != nil {
		bridge.idleTimer.Reset(mihomoBridgeIdleTTL)
		return
	}
	bridge.idleTimer = time.AfterFunc(mihomoBridgeIdleTTL, func() {
		// 等待同一节点的复用探测完成，再检查是否已续期或被实例占用。
		unlock := m.lockLaunchForKey(key)
		defer unlock()
		m.reclaimMihomoBridgeIfIdle(key, bridge)
	})
}

func (m *ClashManager) EnsureNodeBridge(proxyConfig string, proxies []config.BrowserProxy, proxyId string) (string, error) {
	return m.EnsureNodeBridgeContext(context.Background(), proxyConfig, proxies, proxyId)

}

func (m *ClashManager) EnsureNodeBridgeContext(ctx context.Context, proxyConfig string, proxies []config.BrowserProxy, proxyId string) (string, error) {
	proxyURL, _, err := m.ensureNodeBridgeContext(ctx, proxyConfig, proxies, proxyId, false)
	return proxyURL, err
}

func (m *ClashManager) AcquireNodeBridge(proxyConfig string, proxies []config.BrowserProxy, proxyId string) (string, *MihomoNodeBridge, error) {
	return m.ensureNodeBridgeContext(context.Background(), proxyConfig, proxies, proxyId, true)
}

// ReleaseNodeBridge releases only the acquired process. A restarted node reuses the same key.
func (m *ClashManager) ReleaseNodeBridge(bridge *MihomoNodeBridge) {
	if m == nil || bridge == nil {
		return
	}
	m.mu.Lock()
	if m.NodeBridges[bridge.NodeKey] != bridge || bridge.RefCount <= 0 {
		m.mu.Unlock()
		return
	}
	bridge.RefCount--
	bridge.LastUsedAt = time.Now()
	if bridge.RefCount > 0 {
		m.mu.Unlock()
		return
	}
	bridge.markStoppedLocked()
	delete(m.NodeBridges, bridge.NodeKey)
	m.mu.Unlock()

	if bridge.Cmd != nil && bridge.Cmd.Process != nil {
		_ = bridge.Cmd.Process.Kill()
	}
}

func (m *ClashManager) ensureNodeBridge(proxyConfig string, proxies []config.BrowserProxy, proxyId string, pin bool) (string, *MihomoNodeBridge, error) {
	return m.ensureNodeBridgeContext(context.Background(), proxyConfig, proxies, proxyId, pin)
}

func (m *ClashManager) ensureNodeBridgeContext(ctx context.Context, proxyConfig string, proxies []config.BrowserProxy, proxyId string, pin bool) (string, *MihomoNodeBridge, error) {
	log := logger.New("Mihomo")
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	src := strings.TrimSpace(resolveProxyConfig(proxyConfig, proxies, proxyId))
	if src == "" {
		return "", nil, fmt.Errorf("未找到代理节点")
	}
	if strings.EqualFold(src, "direct://") {
		return "direct://", nil, nil
	}

	// 订阅 DNS 必须参与桥接键与配置：节点域名解析结果不同会直接导致握手失败
	dnsServers := BridgeDNSServers(m.Config, proxyConfig, proxies, proxyId)
	key := ComputeBridgeKey(src, dnsServers, ProxyKernelMihomo)
	unlock := m.lockLaunchForKey(key)
	defer unlock()

	if proxyURL, reused, err := m.tryReuseMihomoNodeBridgeContext(ctx, key, pin); err != nil {
		return "", nil, err
	} else if reused != nil {
		log.Info("复用 mihomo 桥接", logger.F("engine", "mihomo"), logger.F("key", key[:8]), logger.F("proxy_url", proxyURL))
		return proxyURL, reused, nil
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}

	binaryPath, err := m.resolveMihomoBinary()
	if err != nil {
		return "", nil, err
	}
	node, err := buildMihomoNode(src)
	if err != nil {
		return "", nil, err
	}
	port, err := nextAvailablePort()
	if err != nil {
		return "", nil, err
	}
	controllerPort, err := nextAvailablePort()
	if err != nil {
		return "", nil, err
	}
	cfgPath, err := m.buildMihomoNodeConfig(key, node, port, controllerPort, dnsServers)
	if err != nil {
		return "", nil, err
	}

	cmd := exec.Command(binaryPath, "-f", cfgPath, "-d", filepath.Dir(cfgPath))
	hideWindow(cmd)
	cmd.Dir = filepath.Dir(cfgPath)
	stderrPath := filepath.Join(filepath.Dir(cfgPath), "mihomo-stderr.log")
	stderrFile, _ := os.Create(stderrPath)
	if stderrFile != nil {
		cmd.Stderr = stderrFile
	}
	if err := cmd.Start(); err != nil {
		if stderrFile != nil {
			stderrFile.Close()
		}
		return "", nil, fmt.Errorf("mihomo 启动失败: %w", err)
	}
	if err := ctx.Err(); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if stderrFile != nil {
			stderrFile.Close()
		}
		return "", nil, err
	}
	bridge := &MihomoNodeBridge{NodeKey: key, Port: port, ControllerPort: controllerPort, Cmd: cmd, Pid: cmd.Process.Pid, ConfigPath: cfgPath, Running: true, ExitDone: make(chan struct{})}
	if pin {
		bridge.RefCount = 1
	}
	m.watchMihomoNodeBridge(bridge)
	if err := waitTCPPortReadyContext(ctx, "127.0.0.1", port, 10*time.Second); err != nil {
		if stderrFile != nil {
			stderrFile.Close()
		}
		_ = cmd.Process.Kill()
		return "", nil, fmt.Errorf("mihomo mixed-port 未就绪: %w", err)
	}
	if err := waitTCPPortReadyContext(ctx, "127.0.0.1", controllerPort, 10*time.Second); err != nil {
		if stderrFile != nil {
			stderrFile.Close()
		}
		_ = cmd.Process.Kill()
		return "", nil, fmt.Errorf("mihomo 控制端口未就绪: %w", err)
	}
	if err := ctx.Err(); err != nil {
		m.discardMihomoNodeBridge(key, bridge)
		if stderrFile != nil {
			stderrFile.Close()
		}
		return "", nil, err
	}
	if stderrFile != nil {
		stderrFile.Close()
	}
	m.registerMihomoNodeBridge(key, bridge)
	if err := ctx.Err(); err != nil {
		m.discardMihomoNodeBridge(key, bridge)
		return "", nil, err
	}
	log.Info("mihomo 内核进程已启动", logger.F("engine", "mihomo"), logger.F("key", key[:8]), logger.F("pid", bridge.Pid), logger.F("port", port))
	return fmt.Sprintf("http://127.0.0.1:%d", port), bridge, nil
}

func (m *ClashManager) tryReuseMihomoNodeBridge(key string, pin bool) (string, bool) {
	proxyURL, reused, _ := m.tryReuseMihomoNodeBridgeContext(context.Background(), key, pin)
	return proxyURL, reused != nil
}

func (m *ClashManager) tryReuseMihomoNodeBridgeContext(ctx context.Context, key string, pin bool) (string, *MihomoNodeBridge, error) {
	if m == nil {
		return "", nil, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	m.mu.Lock()
	if m.NodeBridges == nil {
		m.NodeBridges = map[string]*MihomoNodeBridge{}
	}
	bridge := m.NodeBridges[key]
	// 由 watchMihomoNodeBridge 在锁内更新 Running，避免与 Cmd.Wait 并发读写 ProcessState。
	if bridge == nil || !bridge.Running || bridge.Cmd == nil || bridge.Cmd.Process == nil {
		if bridge != nil {
			bridge.markStoppedLocked()
		}
		delete(m.NodeBridges, key)
		m.mu.Unlock()
		return "", nil, nil
	}
	m.mu.Unlock()
	if err := waitTCPPortReadyContext(ctx, "127.0.0.1", bridge.Port, 800*time.Millisecond); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return "", nil, ctxErr
		}
		m.discardMihomoNodeBridge(key, bridge)
		return "", nil, nil
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	m.mu.Lock()
	if m.NodeBridges[key] != bridge || !bridge.Running {
		m.mu.Unlock()
		return "", nil, nil
	}
	if pin {
		bridge.RefCount++
	}
	m.touchMihomoNodeBridgeLocked(key, bridge)
	m.mu.Unlock()
	return fmt.Sprintf("http://127.0.0.1:%d", bridge.Port), bridge, nil
}

func (m *ClashManager) discardMihomoNodeBridge(key string, bridge *MihomoNodeBridge) {
	if bridge == nil {
		return
	}
	m.mu.Lock()
	bridge.markStoppedLocked()
	if current, ok := m.NodeBridges[key]; ok && current == bridge {
		delete(m.NodeBridges, key)
	}
	m.mu.Unlock()
	if bridge.Cmd != nil && bridge.Cmd.Process != nil {
		_ = bridge.Cmd.Process.Kill()
	}
}

func (m *ClashManager) TestNodeDelay(proxyId string, proxies []config.BrowserProxy, cfg *SpeedTestConfig) TestResult {
	src := strings.TrimSpace(resolveProxyConfig("", proxies, proxyId))
	if src == "" {
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: "代理配置为空"}
	}
	if strings.EqualFold(src, "direct://") {
		return TestResult{ProxyId: proxyId, Ok: true, LatencyMs: 0, Engine: "direct"}
	}
	if m == nil {
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: "mihomo 管理器未初始化"}
	}
	_, bridge, err := m.AcquireNodeBridge(src, proxies, proxyId)
	if err != nil {
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: err.Error()}
	}
	defer m.ReleaseNodeBridge(bridge)
	m.mu.Lock()
	ready := bridge != nil && m.NodeBridges[bridge.NodeKey] == bridge && bridge.Running && bridge.ControllerPort > 0
	m.mu.Unlock()
	if !ready {
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: "mihomo 控制端口未就绪"}
	}
	timeout := 10 * time.Second
	testURL := DefaultSpeedTestURL
	if cfg != nil {
		if cfg.Timeout > 0 {
			timeout = cfg.Timeout
		}
		if urls := normalizeSpeedTestURLs(cfg.URLs); len(urls) > 0 {
			testURL = urls[0]
		}
	}
	apiURL := fmt.Sprintf(
		"http://127.0.0.1:%d/proxies/%s/delay?timeout=%d&url=%s",
		bridge.ControllerPort,
		url.PathEscape("proxy-out"),
		int(timeout.Milliseconds()),
		url.QueryEscape(testURL),
	)
	client := &http.Client{Timeout: timeout + time.Second}
	resp, err := client.Get(apiURL)
	if err != nil {
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: "mihomo 延迟测试失败: " + err.Error()}
	}
	defer resp.Body.Close()
	var payload struct {
		Delay int64  `json:"delay"`
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: "mihomo 延迟结果解析失败: " + err.Error()}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if payload.Error != "" {
			return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: payload.Error}
		}
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: fmt.Sprintf("mihomo 延迟测试失败: HTTP %d", resp.StatusCode)}
	}
	if payload.Delay <= 0 {
		if payload.Error != "" {
			return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: payload.Error}
		}
		return TestResult{ProxyId: proxyId, Ok: false, Engine: "mihomo", Error: "mihomo 延迟测试无结果"}
	}
	return TestResult{ProxyId: proxyId, Ok: true, LatencyMs: payload.Delay, Engine: "mihomo"}
}

func (m *ClashManager) registerMihomoNodeBridge(key string, bridge *MihomoNodeBridge) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.NodeBridges == nil {
		m.NodeBridges = map[string]*MihomoNodeBridge{}
	}
	if old := m.NodeBridges[key]; old != nil && old != bridge {
		old.markStoppedLocked()
		if old.Cmd != nil && old.Cmd.Process != nil {
			_ = old.Cmd.Process.Kill()
		}
	}
	m.NodeBridges[key] = bridge
	m.touchMihomoNodeBridgeLocked(key, bridge)
}

func (m *ClashManager) watchMihomoNodeBridge(bridge *MihomoNodeBridge) {
	if m == nil || bridge == nil || bridge.Cmd == nil {
		return
	}
	go func() {
		err := bridge.Cmd.Wait()
		m.mu.Lock()
		unexpected := bridge.Running && m.NodeBridges[bridge.NodeKey] == bridge
		bridge.markStoppedLocked()
		bridge.ExitErr = err
		if current := m.NodeBridges[bridge.NodeKey]; current == bridge {
			delete(m.NodeBridges, bridge.NodeKey)
		}
		m.mu.Unlock()
		close(bridge.ExitDone)
		if unexpected && m.OnNodeBridgeDied != nil {
			if err == nil {
				err = fmt.Errorf("mihomo 桥接进程意外退出")
			}
			m.OnNodeBridgeDied(bridge.NodeKey, err)
		}
	}()
}

func (m *ClashManager) lockLaunchForKey(key string) func() {
	if m == nil {
		return func() {}
	}
	m.mu.Lock()
	if m.launchLocks == nil {
		m.launchLocks = make(map[string]*bridgeLaunchLock)
	}
	lock := m.launchLocks[key]
	if lock == nil {
		lock = &bridgeLaunchLock{}
		m.launchLocks[key] = lock
	}
	lock.refs++
	m.mu.Unlock()

	lock.mu.Lock()
	return func() {
		lock.mu.Unlock()
		m.mu.Lock()
		lock.refs--
		if lock.refs <= 0 && m.launchLocks[key] == lock {
			delete(m.launchLocks, key)
		}
		m.mu.Unlock()
	}
}

func (m *ClashManager) buildMihomoNodeConfig(key string, node map[string]interface{}, port int, controllerPort int, dnsServers string) (string, error) {
	baseDir := m.resolveMihomoWorkdir(key)
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return "", err
	}
	name := strings.TrimSpace(getMapString(node, "name"))
	if name == "" {
		name = "node"
		node["name"] = name
	}
	payload := map[string]interface{}{
		"mixed-port":          port,
		"external-controller": fmt.Sprintf("127.0.0.1:%d", controllerPort),
		"allow-lan":           false,
		"mode":                "rule",
		"log-level":           "warning",
		"ipv6":                true,
		"unified-delay":       true,
		"tcp-concurrent":      false,
		"proxies":             []interface{}{node},
		"proxy-groups": []interface{}{
			map[string]interface{}{
				"name":    "proxy-out",
				"type":    "select",
				"proxies": []interface{}{name},
			},
		},
		"rules": []interface{}{"MATCH,proxy-out"},
	}
	// 注入订阅 DNS（含 proxy-server-nameserver），否则节点域名会走系统 DNS 解析
	dnsConfig := buildMihomoDNSConfig(dnsServers)
	if err := validateBridgeDNSConfig(dnsServers, "Mihomo", dnsConfig != nil); err != nil {
		return "", err
	}
	if len(dnsConfig) > 0 {
		payload["dns"] = dnsConfig
	}
	cfgPath := filepath.Join(baseDir, "mihomo-config.yaml")
	data, err := yaml.Marshal(payload)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(cfgPath, data, 0o644); err != nil {
		return "", err
	}
	return cfgPath, nil
}

func buildMihomoNode(src string) (map[string]interface{}, error) {
	var payload interface{}
	if err := yaml.Unmarshal([]byte(src), &payload); err == nil {
		if node := pickClashNode(payload); node != nil {
			return cloneStringInterfaceMap(node), nil
		}
	}
	mapping, err := proxyConfigToMapping(src)
	if err != nil {
		return nil, fmt.Errorf("mihomo 节点解析失败: %w", err)
	}
	out := map[string]interface{}{}
	for key, value := range mapping {
		out[key] = value
	}
	return out, nil
}

func (m *ClashManager) resolveMihomoBinary() (string, error) {
	if m == nil || m.Config == nil {
		return "", fmt.Errorf("mihomo 管理器未初始化")
	}
	candidates := []string{}
	if configured := strings.TrimSpace(m.Config.Browser.ClashBinaryPath); configured != "" {
		candidates = append(candidates, resolveEnvPath(configured, m.AppRoot))
	}
	for _, name := range []string{"mihomo.exe", "mihomo", "clash-meta.exe", "clash-meta", "clash.exe", "clash"} {
		if path, err := exec.LookPath(name); err == nil {
			candidates = append(candidates, path)
		}
	}
	if runtime.GOOS == "windows" {
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			candidates = append(candidates,
				filepath.Join(appData, "mihomo-party", "mihomo.exe"),
				filepath.Join(appData, "mihomo-party", "core", "mihomo.exe"),
				filepath.Join(appData, "mihomo-party", "core", "mihomo-windows-amd64.exe"),
			)
		}
	}
	if m.AppRoot != "" {
		candidates = append(candidates,
			filepath.Join(m.AppRoot, "bin", "mihomo.exe"),
			filepath.Join(m.AppRoot, "bin", "mihomo"),
			filepath.Join(m.AppRoot, "bin", runtime.GOOS+"-"+runtime.GOARCH, "mihomo", "mihomo.exe"),
			filepath.Join(m.AppRoot, "bin", runtime.GOOS+"-"+runtime.GOARCH, "mihomo", "mihomo"),
			filepath.Join(m.AppRoot, "bin", runtime.GOOS+"-"+runtime.GOARCH, "mihomo.exe"),
			filepath.Join(m.AppRoot, "bin", runtime.GOOS+"-"+runtime.GOARCH, "mihomo"),
		)
	}
	for _, candidate := range candidates {
		candidate = fsutil.NormalizePathInput(candidate)
		if candidate == "" {
			continue
		}
		if !filepath.IsAbs(candidate) && m.AppRoot != "" {
			candidate = apppath.Resolve(m.AppRoot, candidate)
		}
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			if err := fsutil.EnsureExecutable(candidate); err != nil {
				return "", fmt.Errorf("mihomo 文件不可执行: %s: %w", candidate, err)
			}
			return candidate, nil
		}
	}
	return "", fmt.Errorf("mihomo/clash 可执行文件未找到，请配置 browser.clash_binary_path")
}

func (m *ClashManager) resolveMihomoWorkdir(key string) string {
	root := "data"
	if m != nil && m.Config != nil {
		root = strings.TrimSpace(m.Config.Browser.UserDataRoot)
		if root == "" {
			root = "data"
		}
	}
	if !filepath.IsAbs(root) && m != nil {
		root = apppath.Resolve(m.AppRoot, root)
	}
	return filepath.Join(root, "_mihomo", key)
}

func waitTCPPortReady(host string, port int, timeout time.Duration) error {
	return waitTCPPortReadyContext(context.Background(), host, port, timeout)
}

func waitTCPPortReadyContext(ctx context.Context, host string, port int, timeout time.Duration) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline := time.Now().Add(timeout)
	address := net.JoinHostPort(host, strconv.Itoa(port))
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		probeTimeout := 200 * time.Millisecond
		if remaining := time.Until(deadline); remaining < probeTimeout {
			probeTimeout = remaining
		}
		dialer := &net.Dialer{Timeout: probeTimeout}
		conn, err := dialer.DialContext(ctx, "tcp", address)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if time.Now().After(deadline) {
			return err
		}
		pause := 100 * time.Millisecond
		if remaining := time.Until(deadline); remaining < pause {
			pause = remaining
		}
		timer := time.NewTimer(pause)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return ctx.Err()
		case <-timer.C:
		}
	}
}
