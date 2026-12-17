//go:build linux && cgo

package backend

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestBrowserWorkspaceI3(t *testing.T) {
	chrome := os.Getenv("ANT_WORKSPACE_TEST_CHROME")
	if chrome == "" {
		t.Skip("set ANT_WORKSPACE_TEST_CHROME to test placement with Xvfb, i3 and Chromium")
	}
	workDir, err := os.MkdirTemp("/var/tmp", "ant-workspace-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("isolated fixture directory %s", workDir)
	t.Cleanup(func() {
		if err := os.RemoveAll(workDir); err != nil {
			t.Error(err)
		}
	})
	for _, env := range []string{"XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME"} {
		dir := filepath.Join(workDir, env)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv(env, dir)
	}
	t.Setenv("I3SOCK", "")
	dbusAddress := "unix:path=" + filepath.Join(workDir, "missing-dbus.sock")
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", dbusAddress)
	t.Setenv("DBUS_SYSTEM_BUS_ADDRESS", dbusAddress)
	t.Setenv("NO_AT_BRIDGE", "1")
	t.Setenv("DISPLAY", startWorkspaceTestXvfb(t, workDir))

	socket := filepath.Join(workDir, "i3.sock")
	config := filepath.Join(workDir, "i3.conf")
	if err := os.WriteFile(config, []byte("font pango:monospace 8\nfocus_follows_mouse no\nipc-socket "+socket+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	startWorkspaceTestProcess(t, workDir, "i3", exec.Command("i3", "-c", config))
	waitWorkspaceTest(t, "i3 IPC", func() bool {
		_, err := profileWindowMarkerI3Request(socket, 1, "")
		return err == nil
	})
	// Resolve the socket from the isolated X server, even with a stale inherited value.
	t.Setenv("I3SOCK", filepath.Join(workDir, "missing.sock"))

	const launchWorkspace = "Ant launch destination"
	const laterWorkspace = "Other workspace"
	workspaceTestI3Command(t, socket, `workspace "`+launchWorkspace+`"; open`)
	destination := captureBrowserWorkspace()
	if !destination.active() || !destination.isFocused() {
		t.Fatal("did not capture the focused workspace on the isolated display")
	}
	workspaceTestI3Command(t, socket, `workspace "`+laterWorkspace+`"`)
	if destination.isFocused() {
		t.Fatal("captured workspace followed the later focus change")
	}

	const unrelatedClass = "ant-workspace-unrelated"
	const launchClass = "ant-workspace-launch"
	pageServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "<!doctype html><title>Workspace fixture</title>")
	}))
	t.Cleanup(pageServer.Close)
	firstPage, secondPage := pageServer.URL+"/first", pageServer.URL+"/second"
	startWorkspaceTestChrome(t, workDir, chrome, unrelatedClass, "about:blank")
	launched, stopLaunched := startWorkspaceTestChrome(t, workDir, chrome, launchClass, firstPage)
	assertWorkspaceTestWindows(t, socket, launchClass, laterWorkspace)
	assertWorkspaceTestWindows(t, socket, unrelatedClass, laterWorkspace)

	done := make(chan struct{})
	defer close(done)
	destination.trackStartupWindows(launched.pid, done)
	assertWorkspaceTestWindows(t, socket, launchClass, launchWorkspace)
	if _, err := cdpBrowserCallResult(launched.debugPort, "Target.createTarget", map[string]any{"url": secondPage, "newWindow": true}); err != nil {
		t.Fatal(err)
	}
	assertWorkspaceTestWindows(t, socket, launchClass, launchWorkspace, launchWorkspace)
	assertWorkspaceTestWindows(t, socket, unrelatedClass, laterWorkspace)
	if destination.isFocused() {
		t.Fatal("startup placement moved focus away from the user's current workspace")
	}

	reopened := captureBrowserWorkspace()
	if !reopened.isFocused() || !reopened.placeWindows(launched) {
		t.Fatal("could not move an existing instance to the newly focused workspace")
	}
	windows := assertWorkspaceTestWindows(t, socket, launchClass, laterWorkspace, laterWorkspace)

	// Preserve a real two-window Chromium session on two different workspaces.
	const savedWorkspace = "Saved workspace"
	workspaceTestI3Command(t, socket, `workspace "`+savedWorkspace+`"; open; workspace "`+laterWorkspace+`"`)
	workspaceTestI3Command(t, socket, fmt.Sprintf(`[id="%d"] move container to workspace "%s"`, windows[0], savedWorkspace))
	assertWorkspaceTestWindows(t, socket, launchClass, laterWorkspace, savedWorkspace)
	assertWorkspaceTestTabs(t, launched.debugPort, firstPage, secondPage)
	stopLaunched()
	assertWorkspaceTestWindows(t, socket, launchClass)

	workspaceTestI3Command(t, socket, `workspace "`+launchWorkspace+`"`)
	restoreDestination := captureBrowserWorkspace()
	workspaceTestI3Command(t, socket, `workspace "`+laterWorkspace+`"`)
	restored, _ := startWorkspaceTestChrome(t, workDir, chrome, launchClass, "--restore-last-session")
	waitWorkspaceTestWindows(t, socket, launchClass, "two restored windows outside the captured workspace", func(got []string) bool {
		return len(got) == 2 && !slices.Contains(got, launchWorkspace)
	})
	restoreDestination.trackStartupWindows(restored.pid, done)
	assertWorkspaceTestWindows(t, socket, launchClass, launchWorkspace, launchWorkspace)
	assertWorkspaceTestTabs(t, restored.debugPort, firstPage, secondPage)
	assertWorkspaceTestWindows(t, socket, unrelatedClass, laterWorkspace)
}

func startWorkspaceTestXvfb(t *testing.T, workDir string) string {
	t.Helper()
	command := exec.Command("Xvfb", "-displayfd", "1", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-s", "0")
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	startWorkspaceTestProcess(t, workDir, "xvfb", command)
	display := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(stdout).ReadString('\n')
		display <- strings.TrimSpace(line)
	}()
	select {
	case line := <-display:
		if _, err := strconv.Atoi(line); err != nil {
			t.Fatalf("invalid Xvfb display number %q", line)
		}
		return ":" + line
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for the isolated Xvfb display")
		return ""
	}
}

func startWorkspaceTestProcess(t *testing.T, workDir, name string, command *exec.Cmd) <-chan struct{} {
	t.Helper()
	logFile, err := os.Create(filepath.Join(workDir, name+".log"))
	if err != nil {
		t.Fatal(err)
	}
	if command.Stdout == nil {
		command.Stdout = logFile
	}
	command.Stderr = logFile
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = command.Start()
	_ = logFile.Close()
	if err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() {
		_ = command.Wait()
		close(exited)
	}()
	t.Cleanup(func() {
		select {
		case <-exited:
		default:
			_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
			select {
			case <-exited:
			case <-time.After(3 * time.Second):
				_ = syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
				<-exited
			}
		}
		if t.Failed() {
			if output, err := os.ReadFile(logFile.Name()); err == nil && len(output) > 0 {
				t.Logf("%s log:\n%s", name, output)
			}
		}
	})
	return exited
}

func startWorkspaceTestChrome(t *testing.T, workDir, chrome, class string, extraArgs ...string) (profileWindowMarkerTarget, func()) {
	t.Helper()
	dir := filepath.Join(workDir, class)
	portFile := filepath.Join(dir, "DevToolsActivePort")
	if err := os.Remove(portFile); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	args := []string{
		"--user-data-dir=" + dir, "--class=" + class,
		"--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", "--ozone-platform=x11",
		"--no-sandbox", "--no-first-run", "--no-default-browser-check", "--password-store=basic",
		"--disable-background-networking", "--disable-breakpad", "--disable-component-update", "--disable-quic",
		"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--proxy-server=http://127.0.0.1:9",
	}
	command := exec.Command(chrome, append(args, extraArgs...)...)
	command.Env = append(os.Environ(), "TMPDIR="+workDir)
	exited := startWorkspaceTestProcess(t, workDir, class, command)
	var port int
	waitWorkspaceTest(t, class+" DevTools port", func() bool {
		data, err := os.ReadFile(portFile)
		if err != nil {
			return false
		}
		first, _, _ := strings.Cut(string(data), "\n")
		port, _ = strconv.Atoi(first)
		return port > 0
	})
	stop := func() {
		select {
		case <-exited:
			return
		default:
		}
		_, _ = cdpBrowserCallResult(port, "Browser.close", nil)
		select {
		case <-exited:
		case <-time.After(5 * time.Second):
			t.Error("isolated Chromium did not exit after Browser.close")
		}
	}
	t.Cleanup(stop)
	return profileWindowMarkerTarget{pid: command.Process.Pid, debugPort: port, userDataDir: dir}, stop
}

func workspaceTestI3Command(t *testing.T, socket, command string) {
	t.Helper()
	response, err := profileWindowMarkerI3Request(socket, 0, command)
	if err != nil {
		t.Fatal(err)
	}
	var replies []struct{ Success bool }
	if err := json.Unmarshal(response, &replies); err != nil || len(replies) == 0 {
		t.Fatalf("i3 returned invalid replies for %q: %s", command, response)
	}
	for _, reply := range replies {
		if !reply.Success {
			t.Fatalf("i3 rejected %q: %s", command, response)
		}
	}
}

func assertWorkspaceTestWindows(t *testing.T, socket, class string, want ...string) []uint32 {
	t.Helper()
	return waitWorkspaceTestWindows(t, socket, class, fmt.Sprintf("windows in %v", want), func(got []string) bool {
		slices.Sort(got)
		return slices.Equal(got, want)
	})
}

func waitWorkspaceTestWindows(t *testing.T, socket, class, description string, match func([]string) bool) []uint32 {
	t.Helper()
	var got []string
	var windows []uint32
	waitWorkspaceTest(t, class+" "+description, func() bool {
		type node struct {
			Name             string
			Type             string
			Window           uint32
			WindowProperties struct{ Class string } `json:"window_properties"`
			Nodes            []node
			FloatingNodes    []node `json:"floating_nodes"`
		}
		data, err := profileWindowMarkerI3Request(socket, 4, "")
		if err != nil {
			return false
		}
		var tree node
		if json.Unmarshal(data, &tree) != nil {
			return false
		}
		got = got[:0]
		windows = windows[:0]
		var visit func(node, string)
		visit = func(n node, workspace string) {
			if n.Type == "workspace" {
				workspace = n.Name
			}
			if n.Window != 0 && n.WindowProperties.Class == class {
				got = append(got, workspace)
				windows = append(windows, n.Window)
			}
			for _, children := range [][]node{n.Nodes, n.FloatingNodes} {
				for _, child := range children {
					visit(child, workspace)
				}
			}
		}
		visit(tree, "")
		return match(got)
	})
	return windows
}

func assertWorkspaceTestTabs(t *testing.T, port int, want ...string) {
	t.Helper()
	waitWorkspaceTest(t, fmt.Sprintf("Chromium tabs with URLs %v", want), func() bool {
		body, err := cdpGetEndpointBody(port, "/json/list")
		var targets []struct{ Type, URL string }
		if err != nil || json.Unmarshal(body, &targets) != nil {
			return false
		}
		var pages []string
		for _, target := range targets {
			if target.Type == "page" {
				pages = append(pages, target.URL)
			}
		}
		slices.Sort(pages)
		return slices.Equal(pages, want)
	})
}

func waitWorkspaceTest(t *testing.T, description string, ready func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); {
		if ready() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", description)
}
