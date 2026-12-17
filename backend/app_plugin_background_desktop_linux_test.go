//go:build linux && cgo

package backend

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"ant-chrome/backend/internal/browser"
)

type pluginFocusEvent struct {
	Kind  string `json:"kind"`
	Value uint32 `json:"value,omitempty"`
}

func TestPluginBackgroundDesktopFocusCold(t *testing.T) {
	testPluginBackgroundDesktopFocus(t, false)
}

func TestPluginBackgroundDesktopI3(t *testing.T) {
	testPluginBackgroundDesktopFocus(t, true)
}

func testPluginBackgroundDesktopFocus(t *testing.T, tiling bool) {
	t.Helper()
	if os.Getenv("ANT_PLUGIN_BACKGROUND_DESKTOP") != "1" {
		t.Skip("run scripts/test-extension-background.sh for the isolated desktop proof")
	}
	chrome, report := os.Getenv("ANT_PLUGIN_BACKGROUND_CHROMIUM"), os.Getenv("ANT_PLUGIN_BACKGROUND_REPORT")
	watcher := os.Getenv("ANT_PLUGIN_BACKGROUND_WATCH")
	if watcher == "" {
		watcher = "/work/watch"
	}
	if tiling != backgroundTaskRequiresExistingWindow() {
		t.Fatal("unexpected window manager for this desktop test")
	}
	if !filepath.IsAbs(chrome) || !filepath.IsAbs(report) || os.Getenv("DISPLAY") == "" {
		t.Fatal("isolated desktop, Chromium, and evidence directory are required")
	}
	// Chromium creates its process-singleton socket in TMPDIR, which has
	// the X11 helper directory and a Unix socket path limit.
	parent := os.Getenv("ANT_PLUGIN_BACKGROUND_TMP")
	if parent == "" {
		parent = "/tmp"
	}
	work, err := os.MkdirTemp(parent, "ant-focus-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(work); err != nil {
			t.Error(err)
		}
	})
	t.Setenv("TMPDIR", work)
	observer, _ := startWorkspaceTestChrome(t, work, chrome, "ant-focus-observer", "data:text/html,<title>Ant observer</title><h1>Observer tab</h1>")
	active := func() uint32 {
		t.Helper()
		out, err := exec.Command("xdotool", "getactivewindow").Output()
		if err != nil {
			t.Fatal(err)
		}
		value, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 32)
		if err != nil || value == 0 {
			t.Fatalf("invalid foreground window: %q", out)
		}
		return uint32(value)
	}
	var foreground uint32
	waitWorkspaceTest(t, "foreground observer", func() bool {
		out, err := exec.Command("xdotool", "search", "--onlyvisible", "--class", "ant-focus-observer").Output()
		if err != nil {
			return false
		}
		id, err := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 32)
		if err != nil || id == 0 {
			return false
		}
		foreground = uint32(id)
		return active() == foreground
	})
	observerPages, err := keyPouchPageIDs(context.Background(), observer.debugPort)
	if err != nil || len(observerPages) != 1 {
		t.Fatalf("observer has no unique active page: %v, %v", observerPages, err)
	}

	baseline, cancelBaseline := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelBaseline()
	observerTab, closeObserverTab := coldOutlookPage(t, context.Background(), observer.debugPort, observerPages[0])
	defer closeObserverTab()
	if out, err := exec.Command("xdotool", "mousemove", "--window", fmt.Sprint(foreground), "200", "180", "click", "1").CombinedOutput(); err != nil {
		t.Fatalf("could not select the observer page: %v %q", err, out)
	}
	if val, err := waitGPTSessionValue(baseline, observerTab, `document.hasFocus() && !document.hidden || null`, true); err != nil || val["value"] != true {
		t.Fatal("the observer tab did not establish DOM focus")
	}
	if _, err := observerTab("Runtime.evaluate", map[string]any{
		"expression": `window.antFocusInterruptions = []; window.addEventListener('blur', () => antFocusInterruptions.push('blur'));
			document.addEventListener('visibilitychange', () => antFocusInterruptions.push(document.visibilityState))`,
	}); err != nil {
		t.Fatal(err)
	}
	windowState := func() string {
		t.Helper()
		out, err := exec.Command("xprop", "-id", fmt.Sprint(foreground), "_NET_WM_STATE", "_NET_WM_DESKTOP").CombinedOutput()
		if err != nil {
			t.Fatalf("could not read the observer window state: %v %q", err, out)
		}
		return string(out)
	}
	initialState := windowState()

	evidenceFile := "native-focus-events.jsonl"
	if tiling {
		evidenceFile = "native-i3-focus-events.jsonl"
	}
	eventsFile, err := os.OpenFile(filepath.Join(report, evidenceFile), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer eventsFile.Close()
	cmd := exec.Command(watcher, fmt.Sprint(foreground))
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	startWorkspaceTestProcess(t, work, "native-focus-watcher", cmd)
	events := make(chan pluginFocusEvent, 256)
	go func() {
		defer close(events)
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := slices.Clone(scanner.Bytes())
			if _, err := fmt.Fprintln(eventsFile, string(line)); err != nil {
				return
			}
			var event pluginFocusEvent
			if err := json.Unmarshal(line, &event); err != nil {
				return
			}
			events <- event
		}
	}()
	readEvent := func() pluginFocusEvent {
		t.Helper()
		select {
		case event, ok := <-events:
			if !ok {
				t.Fatal("X11 focus watcher ended before the checkpoint")
			}
			return event
		case <-time.After(5 * time.Second):
			t.Fatal("X11 focus watcher failed to report a checkpoint")
			return pluginFocusEvent{}
		}
	}
	checkpoint := func(serial uint32) []pluginFocusEvent {
		t.Helper()
		marker := "ANT_BACKGROUND_FOCUS_MARKER"
		if out, err := exec.Command("xprop", "-root", "-f", marker, "32c", "-set", marker, fmt.Sprint(serial)).CombinedOutput(); err != nil {
			t.Fatalf("could not send X11 checkpoint: %v %q", err, out)
		}
		var captured []pluginFocusEvent
		for {
			event := readEvent()
			if event.Kind == "barrier" && event.Value == serial {
				return captured
			}
			captured = append(captured, event)
		}
	}
	if ready := readEvent(); ready.Kind != "ready" {
		t.Fatalf("unexpected focus watcher startup: %+v", ready)
	}

	visited := make(chan struct{}, 1)
	fixture := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Host != "chatgpt.com" || req.URL.Path != "/" {
			http.NotFound(w, req)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintln(w, "<!doctype html><title>Verify you are human | Ant TLS focus fixture</title><h1>Verify you are human</h1><iframe title=\"captcha\" src=\"/challenge\"></iframe>")
		select {
		case visited <- struct{}{}:
		default:
		}
	}))
	t.Cleanup(fixture.Close)
	pin := sha256.Sum256(fixture.Certificate().RawSubjectPublicKeyInfo)
	port := fixture.Listener.Addr().(*net.TCPAddr).Port
	a, records := desktopProfileFixture(t)
	a.browserMgr.CoreDAO = &browserCoreDAOStub{list: []browser.Core{{CoreId: "test", CorePath: chrome, IsDefault: true}}}
	a.config.Browser.DefaultStartURLs = []string{"data:text/html,explicit-open-fixture"}
	a.config.Browser.RestoreLastSession = true
	if err := a.browserMgr.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	create := func(name, class string) *BrowserProfile {
		t.Helper()
		p, err := a.BrowserProfileCreate(BrowserProfileInput{ProfileName: name, CoreId: "test", UserDataDir: filepath.Join(work, class), ProxyId: "__direct__",
			LaunchArgs: []string{"--no-sandbox", "--no-first-run", "--ozone-platform=x11", "--password-store=basic", "--no-proxy-server",
				"--disable-background-networking", "--disable-component-update",
				"--class=" + class, "--host-resolver-rules=MAP chatgpt.com 127.0.0.1:" + strconv.Itoa(port) + ", MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
				"--ignore-certificate-errors-spki-list=" + base64.StdEncoding.EncodeToString(pin[:])}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := a.BrowserInstanceStop(p.ProfileId); err != nil {
				t.Error(err)
			}
		})
		return p
	}
	cold := create("refund@gmail.com", "ant-focus-refund")
	ordinary := create("ordinary@example.test", "ant-focus-ordinary")
	if active() != foreground {
		t.Fatal("the observer was not foreground before the cold task")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	quiet := func(serial uint32) {
		t.Helper()
		for _, event := range checkpoint(serial) {
			if event.Kind == "visibility" {
				t.Log("Chromium briefly maps the compact task window before minimizing it")
			}
			if event.Kind == "window" || event.Kind == "workspace" || event.Kind == "state" {
				t.Fatalf("the plugin task interrupted the foreground: %+v", event)
			}
		}
		observerResult, err := observerTab("Runtime.evaluate", map[string]any{
			"expression": `({focused: document.hasFocus(), hidden: document.hidden, events: antFocusInterruptions})`, "returnByValue": true,
		})
		observerState, _ := observerResult["result"].(map[string]any)
		pageState, _ := observerState["value"].(map[string]any)
		pageEvents, _ := pageState["events"].([]any)
		currentWindow, currentState := active(), windowState()
		if err != nil || pageState["focused"] != true || pageState["hidden"] != false || len(pageEvents) != 0 ||
			currentWindow != foreground || currentState != initialState {
			inputFocus, _ := exec.Command("xdotool", "getwindowfocus").Output()
			t.Fatalf("observer changed: DOM=%v CDP=%v err=%v active window=%d→%d input focus=%q state=%q→%q", pageState, observerResult, err, foreground, currentWindow, inputFocus, initialState, currentState)
		}
	}
	verifyVisit := func() {
		t.Helper()
		select {
		case <-visited:
		case <-ctx.Done():
			t.Fatal("the real extension did not navigate the owned login tab to the loopback fixture")
		}
	}
	profileRuntime := func() (int, []string) {
		a.browserMgr.Mutex.Lock()
		defer a.browserMgr.Mutex.Unlock()
		running := a.browserMgr.Profiles[cold.ProfileId]
		return running.DebugPort, slices.Clone(running.LastLaunchArgs)
	}
	_ = checkpoint(401)
	if tiling {
		if err := a.openDesktopRefund(ctx, records, records.rec.ID); !errors.Is(err, errBackgroundWindowRequiresOpen) {
			t.Fatalf("i3 cold launch should wait for an explicit open, got %v", err)
		}
		if port, _ := profileRuntime(); port != 0 || !a.desktopRefundProgress.waiting || len(visited) != 0 {
			t.Fatal("cold pending state started a browser or exercised the network")
		}
		stale := *records
		stale.rec.Email = "changed@example.invalid"
		if err := a.showDesktopRefundProgress(ctx, &stale, records.rec.ID); err == nil {
			t.Fatal("i3 pending action opened an instance for a different account")
		}
		windowless, stopWindowless := startWorkspaceTestChrome(t, work, chrome, "ant-focus-windowless", "--no-startup-window")
		instance, err := connectMofaBrowser(ctx, windowless.debugPort)
		if err != nil {
			t.Fatal(err)
		}
		if tab, closeTab, err := instance.openBackgroundTab(ctx); !errors.Is(err, errMofaBrowser) {
			if closeTab != nil {
				closeTab()
			}
			t.Fatalf("MOFA opened a new window after the original instance lost its last tab: %q, %v", tab.ID, err)
		}
		stopWindowless()
		quiet(402)
		if err := a.showDesktopRefundProgress(ctx, records, records.rec.ID); err != nil {
			t.Fatal(err)
		}
		verifyVisit()
		port, _ := profileRuntime()
		progress, closeProgress := coldOutlookPage(t, ctx, port, a.desktopRefundProgress.target.id)
		defer closeProgress()
		if _, err := waitGPTSessionValue(ctx, progress, `document.getElementById('status')?.textContent.includes('人机验证') && document.hasFocus() || null`, true); err != nil || active() == foreground {
			t.Fatal("explicit i3 open did not activate the exact task’s manual state")
		}
		if _, err := cdpBrowserCallResult(port, "Target.closeTarget", map[string]any{"targetId": a.desktopRefundProgress.target.id}); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("xdotool", "windowactivate", "--sync", fmt.Sprint(foreground),
			"mousemove", "--window", fmt.Sprint(foreground), "200", "180", "click", "1").CombinedOutput(); err != nil {
			t.Fatalf("could not restore the observer for the warm i3 run: %v %q", err, out)
		}
		if val, err := waitGPTSessionValue(ctx, observerTab, `document.hasFocus() && !document.hidden || null`, true); err != nil || val["value"] != true {
			t.Fatal("the observer was not focused before the warm i3 run")
		}
		_, _ = observerTab("Runtime.evaluate", map[string]any{"expression": "antFocusInterruptions.length = 0"})
		initialState = windowState()
		_ = checkpoint(403)
		if err := a.openDesktopRefund(ctx, records, records.rec.ID); err != nil {
			t.Fatal(err)
		}
		verifyVisit()
		progress, closeWarm := coldOutlookPage(t, ctx, port, a.desktopRefundProgress.target.id)
		defer closeWarm()
		if _, err := waitGPTSessionValue(ctx, progress, `document.getElementById('status')?.textContent.includes('人机验证') && !document.hasFocus() || null`, true); err != nil || a.desktopRefundProgress.waiting {
			t.Fatal("warm i3 refund was not running in the existing background window")
		}
		quiet(404)
		t.Log("verified pending cold refund, exact explicit open, and background execution in an existing i3 instance")
		return
	}
	if err := a.openDesktopRefund(ctx, records, records.rec.ID); err != nil {
		t.Fatal(err)
	}
	verifyVisit()
	coldPort, args := profileRuntime()
	if coldPort <= 0 || !slices.Contains(args, "--no-startup-window") || slices.Contains(args, "--restore-last-session") {
		t.Fatal("refund did not start through Chromium's background startup mode")
	}
	coldPages, err := keyPouchPageIDs(ctx, coldPort)
	if err != nil || len(coldPages) != 2 {
		t.Fatalf("expected only the owned progress and login tabs: %v, %v", coldPages, err)
	}
	progress := a.desktopRefundProgress
	picker, closePicker := coldOutlookPage(t, ctx, coldPort, progress.target.id)
	defer closePicker()
	val, err := waitGPTSessionValue(ctx, picker, `document.getElementById('status')?.textContent.includes('人机验证') && !document.hasFocus() || null`, true)
	if err != nil || val["value"] != true {
		t.Fatal("the real background login did not reach manual verification")
	}
	if _, err := a.StartInstance(cold.ProfileId); err != nil {
		t.Fatal(err)
	}
	if _, id, started, err := a.ensurePlaywrightTargetReady(map[string]any{"profileId": cold.ProfileId}); err != nil || started || id != cold.ProfileId {
		t.Fatalf("Playwright warmup did not reuse the background instance: %s, %t, %v", id, started, err)
	}
	quiet(402)

	if err := a.showDesktopRefundProgress(ctx, records, records.rec.ID); err != nil {
		t.Fatal(err)
	}
	val, err = waitGPTSessionValue(ctx, picker, `document.hasFocus() && document.visibilityState === 'visible' || null`, true)
	if err != nil || val["value"] != true || active() == foreground {
		t.Fatal("the explicit progress action did not activate the exact task")
	}
	shown, err := cdpBrowserCallResult(coldPort, "Browser.getWindowForTarget", map[string]any{"targetId": progress.target.id})
	bounds, _ := shown["bounds"].(map[string]any)
	if height, _ := bounds["height"].(float64); err != nil || height < 160 {
		t.Fatalf("explicit progress did not restore a usable window: %v, %v", shown, err)
	}
	activated := active()
	activation := false
	for _, event := range checkpoint(403) {
		activation = activation || event.Kind == "window" && event.Value == activated
	}
	if !activation {
		t.Fatal("the focus watcher missed the explicit task activation")
	}

	if _, err := a.BrowserInstanceStart(ordinary.ProfileId); err != nil {
		t.Fatal(err)
	}
	waitWorkspaceTest(t, "ordinary open foreground browser", func() bool {
		out, err := exec.Command("xdotool", "search", "--onlyvisible", "--class", "ant-focus-ordinary").Output()
		current, parseErr := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 32)
		return err == nil && parseErr == nil && uint32(current) == active()
	})
	stop := func(profileID string) {
		t.Helper()
		if _, err := a.BrowserInstanceStop(profileID); err != nil {
			t.Fatal(err)
		}
	}
	openRefundInBackground := func() {
		t.Helper()
		if out, err := exec.Command("xdotool", "windowactivate", "--sync", fmt.Sprint(foreground)).CombinedOutput(); err != nil {
			t.Fatalf("could not restore the observer window for the next scenario: %v %q", err, out)
		}
		if err := a.openDesktopRefund(ctx, records, records.rec.ID); err != nil {
			t.Fatal(err)
		}
		if active() != foreground {
			t.Fatal("cold refund interrupted the next scenario's foreground")
		}
	}
	assertOrdinaryRefundOpen := func() {
		t.Helper()
		instance, err := a.BrowserInstanceStart(cold.ProfileId)
		if err != nil {
			t.Fatal(err)
		}
		waitWorkspaceTest(t, "ordinary refund instance foreground", func() bool {
			out, err := exec.Command("xdotool", "search", "--onlyvisible", "--class", "ant-focus-refund").Output()
			current, parseErr := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 32)
			return err == nil && parseErr == nil && uint32(current) == active()
		})
		pages, err := keyPouchPageIDs(ctx, instance.DebugPort)
		if err != nil || len(pages) == 0 {
			t.Fatalf("ordinary refund open has no tabs: %v, %v", pages, err)
		}
		window, err := cdpBrowserCallResult(instance.DebugPort, "Browser.getWindowForTarget", map[string]any{"targetId": pages[0]})
		bounds, _ := window["bounds"].(map[string]any)
		if height, _ := bounds["height"].(float64); err != nil || height < 400 {
			t.Fatalf("ordinary refund open did not have usable geometry: %v, %v", window, err)
		}
	}
	stop(cold.ProfileId)
	openRefundInBackground()
	assertOrdinaryRefundOpen()
	stop(cold.ProfileId)
	openRefundInBackground()
	stop(cold.ProfileId)
	assertOrdinaryRefundOpen()
	t.Log("verified real cold refund, focus preservation, exact task progress, and ordinary foreground open of cold and already-running instances")
}
