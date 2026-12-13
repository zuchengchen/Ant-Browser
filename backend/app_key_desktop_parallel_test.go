//go:build linux

package backend

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/browser"
)

// A real child process reserves its assigned port but cannot answer any CDP
// requests until the parent has observed both cold launches.
func serveDesktopTestBrowser(t *testing.T, barrier string) {
	var port string
	for _, arg := range os.Args {
		if value, ok := strings.CutPrefix(arg, "--remote-debugging-port="); ok {
			port = value
		}
	}
	if port == "" {
		t.Fatal("missing debug port")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	res, err := http.Get(barrier)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	timer := time.AfterFunc(30*time.Second, func() { ln.Close() })
	defer timer.Stop()
	_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/version":
			w.Write([]byte(`{"Browser":"Chromium/Test"}`))
		case "/json/list":
			w.Write([]byte(`[{"type":"page","id":"open"}]`))
		case "/json/activate/open":
			reply, err := http.Get(barrier + "/focused")
			if err != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			reply.Body.Close()
			w.WriteHeader(reply.StatusCode)
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestKeyDesktopParallelOpen(t *testing.T) {
	const barrierEnv = "ANT_TEST_DESKTOP_OPEN_BARRIER"
	if barrier := os.Getenv(barrierEnv); barrier != "" {
		serveDesktopTestBrowser(t, barrier)
		return
	}
	a, first := desktopProfileFixture(t)
	second := &testDesktopProfileStore{rec: first.rec, links: first.links}
	second.rec.ID++
	second.rec.UID = "another-offline-uid"
	second.rec.Email = "second@example.invalid"
	accounts := []*testDesktopProfileStore{first, second}
	var launches, focused atomic.Int32
	both := make(chan struct{})
	barrier := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/focused" {
			focused.Add(1)
			return
		}
		if launches.Add(1) == 2 {
			close(both)
		}
		select {
		case <-both:
		case <-time.After(5 * time.Second):
			t.Error("second browser did not start while the first was waiting for CDP")
		}
	}))
	defer barrier.Close()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DISPLAY", "")
	t.Setenv(barrierEnv, barrier.URL)
	t.Setenv("ANT_TEST_DESKTOP_OPEN_BINARY", executable)
	core := filepath.Join(t.TempDir(), "chrome")
	if err := os.WriteFile(core, []byte("#!/bin/sh\nexec \"$ANT_TEST_DESKTOP_OPEN_BINARY\" -test.run=^TestKeyDesktopParallelOpen$ -- \"$@\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := a.browserMgr.SaveCore(browser.CoreInput{CoreName: "synthetic", CorePath: core, IsDefault: true}); err != nil {
		t.Fatal(err)
	}
	a.config.Browser.StartStableWindowMs = 20
	a.config.Browser.DefaultStartURLs = []string{}
	if _, err := a.BrowserProfileCreate(BrowserProfileInput{ProfileName: keyPouchTemplate, ProxyConfig: "direct://"}); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, len(accounts))
	for _, s := range accounts {
		id := keyPouchProfileID(s.rec.Site, s.rec.ID)
		defer func() {
			a.browserMgr.Mutex.Lock()
			defer a.browserMgr.Mutex.Unlock()
			if cmd := a.browserMgr.BrowserProcesses[id]; cmd != nil {
				a.markProfileStoppedLocked(id, a.browserMgr.Profiles[id])
				_ = a.stopProcessCmd(cmd)
			}
		}()
		go func() { results <- a.applyDesktopProfile(s, s.rec.ID, desktopOpen, nil) }()
	}
	for range accounts {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	if t.Failed() {
		return
	}
	for _, s := range accounts {
		if err := a.applyDesktopProfile(s, s.rec.ID, desktopOpen, nil); err != nil {
			t.Fatal(err)
		}
		if s.binds != 1 || s.links[s.rec.ID] != keyPouchProfileID(s.rec.Site, s.rec.ID) {
			t.Fatal("opening an account did not create and reuse a single binding")
		}
	}
	if launches.Load() != 2 || ugCompatCount(t, a, "SELECT count(*) FROM browser_profiles") != 3 {
		t.Fatal("reopening created an extra process or profile")
	}
	if focused.Load() != 4 {
		t.Fatalf("expected one activation per open, got %d", focused.Load())
	}
}
