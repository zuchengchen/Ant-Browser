//go:build !windows

package backend

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBrowserMemoryLimitRejectedBeforeStart(t *testing.T) {
	profile := &BrowserProfile{ProfileId: "limited", MemoryLimitMB: 512}
	// A launch attempt would report a missing executable instead.
	plan := &browserStartPlan{profile: profile, chromeBinaryPath: filepath.Join(t.TempDir(), "missing")}
	app := &App{}
	_, err := app.startBrowserProfileWithPlan(browserStartInput{ProfileID: profile.ProfileId}, plan)
	if err == nil || !strings.Contains(err.Error(), "当前系统不支持实例内存硬限制") || profile.LastError != err.Error() {
		t.Fatalf("unexpected preflight result: error=%v lastError=%q", err, profile.LastError)
	}
}

func TestBrowserMemoryLimitFailureReapsStartedProcess(t *testing.T) {
	t.Setenv("ANT_CHROME_BROWSER_START_ABORT_HELPER", "1")
	cmd := exec.Command(os.Args[0], "-test.run=^TestBrowserStartAbortHelper$")
	monitor, err := newBrowserProcessMonitor(cmd)
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	// Bypass the preflight to exercise a failure after Start, as can happen
	// when Windows cannot attach the new process to a job.
	app := &App{}
	if _, err := app.monitorStartedBrowserProcess(monitor, 512); err == nil {
		t.Fatal("expected memory limit failure")
	}
	select {
	case <-monitor.Done():
		if cmd.ProcessState == nil || cmd.ProcessState.Success() {
			t.Fatalf("process was not stopped and reaped: %v", cmd.ProcessState)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("monitor did not reap failed launch")
	}
}
