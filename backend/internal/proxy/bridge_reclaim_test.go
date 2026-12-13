package proxy

import (
	"context"
	"net"
	"os"
	"os/exec"
	"testing"
	"time"

	"ant-chrome/backend/internal/config"
)

func TestXrayReclaimBridgeIfIdle(t *testing.T) {
	mgr := NewXrayManager(config.DefaultConfig(), t.TempDir())
	key := "xray-reclaim-key"
	mgr.Bridges[key] = &XrayBridge{NodeKey: key, Running: true, LastUsedAt: time.Now()}

	mgr.ReclaimBridgeIfIdle(key)
	if _, exists := mgr.Bridges[key]; exists {
		t.Fatal("idle xray bridge was not reclaimed")
	}

	pinned := &XrayBridge{NodeKey: key, Running: true, RefCount: 1, LastUsedAt: time.Now()}
	mgr.Bridges[key] = pinned
	mgr.ReclaimBridgeIfIdle(key)
	if _, exists := mgr.Bridges[key]; !exists {
		t.Fatal("pinned xray bridge was reclaimed while in use")
	}
}

func TestSingBoxReclaimBridgeIfIdle(t *testing.T) {
	mgr := NewSingBoxManager(config.DefaultConfig(), t.TempDir())
	key := "singbox-reclaim-key"
	mgr.Bridges[key] = &SingBoxBridge{NodeKey: key, Running: true, LastUsedAt: time.Now()}

	mgr.ReclaimBridgeIfIdle(key)
	if _, exists := mgr.Bridges[key]; exists {
		t.Fatal("idle sing-box bridge was not reclaimed")
	}

	mgr.Bridges[key] = &SingBoxBridge{NodeKey: key, Running: true, RefCount: 1, LastUsedAt: time.Now()}
	mgr.ReclaimBridgeIfIdle(key)
	if _, exists := mgr.Bridges[key]; !exists {
		t.Fatal("pinned sing-box bridge was reclaimed while in use")
	}
}

func TestMihomoReclaimBridgeIfIdle(t *testing.T) {
	mgr := NewClashManager(config.DefaultConfig(), t.TempDir())
	key := "mihomo-reclaim-key"
	if mgr.NodeBridges == nil {
		mgr.NodeBridges = map[string]*MihomoNodeBridge{}
	}
	mgr.NodeBridges[key] = &MihomoNodeBridge{NodeKey: key, Running: true, LastUsedAt: time.Now()}

	mgr.ReclaimBridgeIfIdle(key)
	if _, exists := mgr.NodeBridges[key]; exists {
		t.Fatal("idle mihomo bridge was not reclaimed")
	}

	mgr.NodeBridges[key] = &MihomoNodeBridge{NodeKey: key, Running: true, RefCount: 1, LastUsedAt: time.Now()}
	mgr.ReclaimBridgeIfIdle(key)
	if _, exists := mgr.NodeBridges[key]; !exists {
		t.Fatal("pinned mihomo bridge was reclaimed while in use")
	}
}

func startMihomoTestChild(t *testing.T) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestMihomoWarmupExpires$")
	cmd.Env = append(os.Environ(), "ANT_TEST_MIHOMO_CHILD=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	return cmd
}

func TestMihomoWarmupExpires(t *testing.T) {
	if os.Getenv("ANT_TEST_MIHOMO_CHILD") == "1" {
		time.Sleep(20 * time.Second)
		return
	}
	mgr := NewClashManager(config.DefaultConfig(), t.TempDir())
	t.Cleanup(mgr.StopAll)
	cmd := startMihomoTestChild(t)
	const key = "mihomo-expire"
	bridge := &MihomoNodeBridge{NodeKey: key, Running: true, Cmd: cmd, ExitDone: make(chan struct{})}
	mgr.registerMihomoNodeBridge(key, bridge)
	mgr.watchMihomoNodeBridge(bridge)
	mgr.mu.Lock()
	if bridge.idleTimer == nil {
		mgr.mu.Unlock()
		t.Fatal("warmup did not schedule idle cleanup")
	}
	// Trigger the actual timer callback without waiting for a full idle period.
	bridge.LastUsedAt = time.Now().Add(-mihomoBridgeIdleTTL)
	bridge.idleTimer.Reset(0)
	mgr.mu.Unlock()
	select {
	case <-bridge.ExitDone:
	case <-time.After(5 * time.Second):
		t.Fatal("idle warmup process was not reaped")
	}
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	if bridge.Running || bridge.idleTimer != nil || mgr.NodeBridges[key] != nil {
		t.Fatal("expired warmup retained the process or timer")
	}
}

func TestMihomoWarmupReuseAndAcquire(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	mgr := NewClashManager(config.DefaultConfig(), t.TempDir())
	cmd := startMihomoTestChild(t)
	defer cmd.Wait()
	defer mgr.StopAll()
	const key = "mihomo-reuse"
	bridge := &MihomoNodeBridge{
		NodeKey: key, Running: true, Port: listener.Addr().(*net.TCPAddr).Port,
		Cmd: cmd,
	}
	mgr.registerMihomoNodeBridge(key, bridge)
	timer := bridge.idleTimer
	bridge.LastUsedAt = time.Now().Add(-mihomoBridgeIdleTTL)
	if _, reused := mgr.tryReuseMihomoNodeBridge(key, false); !reused {
		t.Fatal("warmup reuse failed")
	}
	mgr.reclaimMihomoBridgeIfIdle(key, bridge)
	if !bridge.Running || timer == nil || bridge.idleTimer != timer || bridge.RefCount != 0 {
		t.Fatal("renewing warmup failed to extend the existing timer")
	}
	for i := 1; i <= 2; i++ {
		if _, reused := mgr.tryReuseMihomoNodeBridge(key, true); !reused {
			t.Fatal("instance failed to acquire warmup")
		}
		if bridge.idleTimer != nil || bridge.RefCount != i {
			t.Fatal("active bridge should be pinned without a timer")
		}
	}
	bridge.LastUsedAt = time.Now().Add(-mihomoBridgeIdleTTL)
	mgr.reclaimMihomoBridgeIfIdle(key, bridge)
	mgr.ReleaseNodeBridge(bridge)
	if !bridge.Running || bridge.RefCount != 1 {
		t.Fatal("shared bridge was reclaimed while in use")
	}
	mgr.ReleaseNodeBridge(bridge)
	if bridge.Running || mgr.NodeBridges[key] != nil {
		t.Fatal("final release did not reclaim the bridge immediately")
	}
}

func TestMihomoWarmupReplacementAndStop(t *testing.T) {
	mgr := NewClashManager(config.DefaultConfig(), t.TempDir())
	t.Cleanup(mgr.StopAll)
	const key = "mihomo-replace"
	old := &MihomoNodeBridge{NodeKey: key, Running: true}
	mgr.registerMihomoNodeBridge(key, old)
	next := &MihomoNodeBridge{NodeKey: key, Running: true}
	mgr.registerMihomoNodeBridge(key, next)
	next.LastUsedAt = time.Now().Add(-mihomoBridgeIdleTTL)
	mgr.reclaimMihomoBridgeIfIdle(key, old)
	if old.idleTimer != nil || old.Running || mgr.NodeBridges[key] != next || !next.Running {
		t.Fatal("stale timer affected the replacement bridge")
	}
	mgr.StopAll()
	if next.idleTimer != nil || next.Running {
		t.Fatal("StopAll retained a warmup timer")
	}
}

func TestMihomoStaleProbeAndInstanceReleaseCannotStopReplacement(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	mgr := NewClashManager(config.DefaultConfig(), t.TempDir())
	const src = "trojan://fixture@127.0.0.1:4443"
	key := ComputeBridgeKey(src, BridgeDNSServers(mgr.Config, src, nil, ""), ProxyKernelMihomo)
	old := &MihomoNodeBridge{
		NodeKey: key, Running: true, Port: listener.Addr().(*net.TCPAddr).Port,
		Cmd: startMihomoTestChild(t),
	}
	defer old.Cmd.Wait()
	defer mgr.StopAll()
	mgr.registerMihomoNodeBridge(key, old)
	_, instance, err := mgr.AcquireNodeBridge(src, nil, "")
	if err != nil || instance != old {
		t.Fatalf("instance failed to acquire the original bridge: %v", err)
	}
	_, releaseProbe, err := AcquireProxyHTTPClient(context.Background(), src, "", nil,
		nil, nil, mgr, nil, config.BrowserConnectorMihomo, time.Second)
	if err != nil || old.RefCount != 2 {
		t.Fatalf("probe failed to share the original bridge: %v", err)
	}

	// A replacement can be warming up or serving another instance by the time
	// the previous process's probe and instance finish.
	next := &MihomoNodeBridge{NodeKey: key, Running: true}
	mgr.registerMihomoNodeBridge(key, next)
	releaseProbe()
	if mgr.NodeBridges[key] != next || !next.Running || next.idleTimer == nil {
		t.Fatal("late probe release reclaimed the replacement warmup")
	}
	mgr.mu.Lock()
	next.RefCount = 1
	mgr.touchMihomoNodeBridgeLocked(key, next)
	mgr.mu.Unlock()
	mgr.ReleaseNodeBridge(instance)
	if mgr.NodeBridges[key] != next || !next.Running || next.RefCount != 1 {
		t.Fatal("late instance release stole the replacement's reference")
	}
	mgr.ReleaseNodeBridge(next)
	if next.Running || mgr.NodeBridges[key] != nil {
		t.Fatal("actual owner could not release the replacement")
	}
}
