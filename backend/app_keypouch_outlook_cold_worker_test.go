//go:build linux

package backend

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"ant-chrome/backend/internal/browser"
	"github.com/gorilla/websocket"
)

const (
	coldOutlookExtension    = "chrome-extension://" + browser.OutlookLoginExtensionID + "/"
	coldOutlookHandoff      = coldOutlookExtension + "handoff.html"
	coldOutlookWorkerURL    = coldOutlookExtension + "toolbar.js"
	coldOutlookAuthorize    = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?redirect_uri=https%3A%2F%2Foutlook.live.com%2Fmail%2F"
	coldOutlookConsumerURL  = "https://login.live.com/oauth20_authorize.srf?redirect_uri=https%3A%2F%2Foutlook.live.com%2Fmail%2F"
	coldOutlookRedirectTime = 13500 * time.Millisecond
	coldOutlookChallenge    = "https://account.live.com/proofs/Add"
	coldOutlookTicket       = "cold_outlook_fixture_ticket_0001"
	coldOutlookRecord       = 42
	coldOutlookRecordEmail  = "record@example.test"
	coldOutlookMailEmail    = "cold-worker-fixture@outlook.com"
	coldOutlookPassword     = "  local----fixture + &  "
)

func TestKeyPouchOutlookColdWorker(t *testing.T) {
	chrome := os.Getenv("ANT_OUTLOOK_TEST_CHROME")
	if chrome == "" {
		t.Skip("set ANT_OUTLOOK_TEST_CHROME to the managed Chrome 150 executable")
	}
	if !filepath.IsAbs(chrome) {
		t.Fatal("ANT_OUTLOOK_TEST_CHROME must be an absolute executable path")
	}
	versionContext, cancelVersion := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelVersion()
	version, err := exec.CommandContext(versionContext, chrome, "--version").Output()
	if err != nil || !strings.Contains(string(version), " 150.") {
		t.Fatalf("expected the Chrome 150 fixture engine: %q, %v", version, err)
	}

	isolateKeyPouchUser(t)
	app, db := startPersistenceTestApp(t)
	m := app.browserMgr
	m.GroupDAO = browser.NewSQLiteGroupDAO(db.GetConn())
	m.ExtensionDAO = browser.NewSQLiteExtensionDAO(db.GetConn())
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	profile := m.Profiles["target"]
	profile.ProfileName = coldOutlookRecordEmail
	if err := m.ProfileDAO.Upsert(profile); err != nil {
		t.Fatal(err)
	}

	web := &coldOutlookWeb{t: t}
	tlsSite := httptest.NewTLSServer(http.HandlerFunc(web.serve))
	t.Cleanup(tlsSite.Close)
	localProxy := coldOutlookLoopbackProxy(t, tlsSite.Listener.Addr().String())
	pin := sha256.Sum256(tlsSite.Certificate().RawSubjectPublicKeyInfo)
	profileDir := m.ResolveUserDataDir(profile)
	extension := app.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
	launch := func() (int, func()) {
		port, closeChrome := launchColdOutlookChrome(t, chrome, profileDir, localProxy.URL, base64.StdEncoding.EncodeToString(pin[:]))
		if warning := app.ensureProfileExtensionsLoaded(profile.ProfileId, port, []string{extension}); warning != "" {
			t.Fatal(warning)
		}
		return port, closeChrome
	}

	// The same temporary profile and unpacked path are reused for all three
	// stages, matching an installed instance upgraded in place.
	restore := coldOutlookLegacyBundle(t, extension, "1.0.0")
	oldPort, closeOld := launch()
	checkColdOutlookTransport(t, oldPort)
	oldCDP, oldDebug := newColdOutlookCDP(t, oldPort, coldOutlookWorkerURL)
	observeColdOutlookWorker(t, oldDebug, func() bool { return oldCDP.activatedRunning.Load() }, false)
	closeOld()
	restore()

	restore = coldOutlookLegacyBundle(t, extension, "1.1.0")
	legacyPort, closeLegacy := launch()
	waitColdOutlookWorkerIdle(t, legacyPort, coldOutlookWorkerURL)
	legacyCDP, legacyDebug := newColdOutlookCDP(t, legacyPort, coldOutlookWorkerURL)
	observeColdOutlookWorker(t, legacyDebug, func() bool {
		return legacyCDP.activatedRunning.Load() || legacyCDP.activatedStopped.Load()
	}, true)
	t.Log("The legacy worker target disappeared during idle. Its activated registration gave no runtime reply within 10 seconds.")
	closeLegacy()
	restore()

	workerURL := coldOutlookBundledWorker(t, extension)
	browserPort, _ := launch()
	cdp, debugPort := newColdOutlookCDP(t, browserPort, workerURL)
	profile.Running, profile.DebugReady, profile.DebugPort = true, true, debugPort
	defer func() {
		if !t.Failed() {
			return
		}
		web.mu.Lock()
		t.Logf("controlled browser requests before failure: %v", web.visits)
		web.mu.Unlock()
		if list, err := cdpBrowserCallResult(browserPort, "Target.getTargets", nil); err == nil {
			if targets, ok := list["targetInfos"].([]any); ok {
				for _, item := range targets {
					target, _ := item.(map[string]any)
					if target["type"] == "page" {
						address, _ := target["url"].(string)
						parsed, _ := url.Parse(address)
						if parsed != nil {
							t.Logf("controlled page address: %s://%s%s", parsed.Scheme, parsed.Host, parsed.Path)
						}
					}
				}
			}
		}
	}()

	waitColdOutlookWorkerIdle(t, browserPort, workerURL)
	observeColdOutlookWorker(t, debugPort, func() bool { return cdp.activatedStopped.Load() }, false)
	t.Log("Chrome reported the upgraded extension's active worker stopped before opening the instance.")

	key := &coldOutlookKeyPouch{t: t, cdp: cdp, browserPort: browserPort, profileID: profile.ProfileId, nonces: make(map[string]bool)}
	site := httptest.NewServer(http.HandlerFunc(key.serve))
	t.Cleanup(site.Close)
	device, err := app.keyPouchDevice(site.URL, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := device.Offer(context.Background(), "local-cold-worker-fixture", "Chrome 150 fixture"); err != nil {
		t.Fatal(err)
	}
	links, err := device.LoadProfileLinks()
	if err != nil {
		t.Fatal(err)
	}
	if err := links.Bind(coldOutlookRecord, profile.ProfileId); err != nil {
		t.Fatal(err)
	}

	for attempt := range 2 {
		if err := app.openKeyPouchRecord(context.Background(), site.URL, "create-open", coldOutlookTicket, func(int) bool { return true }); err != nil {
			t.Fatal(err)
		}
		key.mu.Lock()
		opened := key.opened
		key.mu.Unlock()
		if opened != attempt+1 {
			t.Fatalf("attempt %d yielded %d successful instance-open receipts", attempt+1, opened)
		}
		if attempt == 0 {
			waitColdOutlook(t, coldOutlookRedirectTime+10*time.Second, "locally routed Add email page", func() bool {
				return coldOutlookTarget(t, browserPort, "page", coldOutlookChallenge) != ""
			})
		}
	}
	if cdp.readyReplies.Load() != 2 {
		t.Fatalf("actual worker readiness acknowledgements = %d, want 2", cdp.readyReplies.Load())
	}
	key.mu.Lock()
	requests := append([]string(nil), key.requests...)
	key.mu.Unlock()
	wantRequests := []string{"claim", "outlook-credentials", "complete", "claim", "outlook-credentials", "complete"}
	if !reflect.DeepEqual(requests, wantRequests) {
		t.Fatalf("signed device request order = %v, want %v", requests, wantRequests)
	}

	// An acknowledgement is an opened browser tab. The Microsoft page remains
	// an unsubmitted manual challenge, including after replay of the ticket.
	observeColdOutlookChallenge(t, browserPort)
	web.mu.Lock()
	visits := append([]string(nil), web.visits...)
	web.mu.Unlock()
	wantVisits := []string{"entry", "authorize", "email", "consumer-authorize", "password", "challenge"}
	if !reflect.DeepEqual(visits, wantVisits) {
		t.Fatalf("Microsoft fixture traffic = %v, want %v", visits, wantVisits)
	}
	pages, err := keyPouchPageIDs(context.Background(), browserPort)
	if err != nil || len(pages) != 2 {
		t.Fatalf("expected the fixture's initial tab and one Outlook tab; got %d tabs, %v", len(pages), err)
	}
	t.Log("The cold worker waited for the delayed Outlook redirect, submitted the email and modern consumer password once, and kept Add email open.")
}

func waitColdOutlook(t *testing.T, timeout time.Duration, description string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if condition() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out observing %s", description)
		}
		time.Sleep(60 * time.Millisecond)
	}
}

func waitColdOutlookWorkerIdle(t *testing.T, port int, workerURL string) {
	t.Helper()
	waitColdOutlook(t, 6*time.Second, "started worker for "+workerURL, func() bool {
		return coldOutlookTarget(t, port, "service_worker", workerURL) != ""
	})
	// A browser-level target query does not attach to or keep the worker awake.
	waitColdOutlook(t, 40*time.Second, "idle worker for "+workerURL, func() bool {
		return coldOutlookTarget(t, port, "service_worker", workerURL) == ""
	})
}

func coldOutlookBundledWorker(t *testing.T, extension string) string {
	t.Helper()
	manifest, err := os.ReadFile(filepath.Join(extension, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var packaged struct {
		Background struct {
			Worker string `json:"service_worker"`
		}
	}
	if err := json.Unmarshal(manifest, &packaged); err != nil || packaged.Background.Worker == "" {
		t.Fatal("unreadable Outlook worker manifest")
	}
	worker := coldOutlookExtension + packaged.Background.Worker
	if worker == coldOutlookWorkerURL {
		t.Error("bundled Outlook extension still uses its affected historical worker URL")
	}
	return worker
}

// These two small worker scripts preserve the behavior needed for the
// historical control. The 1.0.0 toolbar has no message listener. The 1.1.0
// upgrade changes it to a module and rejects the credential-free message
// when the new listener is active.
func coldOutlookLegacyBundle(t *testing.T, extension, version string) func() {
	t.Helper()
	manifestPath := filepath.Join(extension, "manifest.json")
	workerPath := filepath.Join(extension, "toolbar.js")
	manifestBytes, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := os.ReadFile(workerPath)
	if err != nil {
		t.Fatal(err)
	}
	var manifest map[string]any
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		t.Fatal(err)
	}
	manifest["version"] = version
	background := map[string]string{"service_worker": "toolbar.js"}
	script := `chrome.action.onClicked.addListener(({ windowId }) => {
  chrome.tabs.create({ windowId, url: 'https://outlook.live.com/mail/?prompt=select_account' })
    .catch(error => console.warn('无法打开 Outlook 登录页', error))
})
`
	if version == "1.0.0" {
		for _, permission := range []string{"permissions", "host_permissions", "minimum_chrome_version"} {
			delete(manifest, permission)
		}
	} else {
		background["type"] = "module"
		script = `import { outlookSelectorURL, registerOutlookLogin } from './login.js'

chrome.action.onClicked.addListener(({ windowId }) => {
  chrome.tabs.create({ windowId, url: outlookSelectorURL })
    .catch(() => console.warn('无法打开 Outlook 登录页'))
})

registerOutlookLogin(chrome)
`
	}
	manifest["background"] = background
	legacy, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	write := func(path string, data []byte) {
		t.Helper()
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(manifestPath, legacy)
	write(workerPath, []byte(script))
	return func() {
		write(manifestPath, manifestBytes)
		write(workerPath, worker)
	}
}

func launchColdOutlookChrome(t *testing.T, chrome, profile, proxyURL, pin string) (int, func()) {
	t.Helper()
	xvfb, err := exec.LookPath("xvfb-run")
	if err != nil {
		t.Fatal(err)
	}
	portFile := filepath.Join(profile, "DevToolsActivePort")
	if err := os.Remove(portFile); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	command := exec.Command(xvfb, "-a", chrome,
		"--user-data-dir="+profile,
		"--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
		"--no-sandbox", "--ozone-platform=x11", "--no-first-run", "--no-default-browser-check", "--password-store=basic",
		"--disable-background-networking", "--disable-component-update", "--disable-quic",
		"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
		"--proxy-server="+proxyURL,
		"--ignore-certificate-errors-spki-list="+pin,
		"about:blank",
	)
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	var waitErr error
	exited := make(chan struct{})
	go func() {
		waitErr = command.Wait()
		close(exited)
	}()
	var port int
	closeChrome := func() {
		t.Helper()
		select {
		case <-exited:
			if waitErr != nil {
				t.Error("isolated Chrome exited before its graceful shutdown")
			}
			return
		default:
		}
		if port > 0 {
			_, _ = cdpBrowserCallResult(port, "Browser.close", nil)
			select {
			case <-exited:
				if waitErr != nil {
					t.Error("isolated Chrome did not shut down cleanly")
				}
				return
			case <-time.After(5 * time.Second):
			}
		}
		_ = syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
		<-exited
		t.Error("isolated Chrome had to be terminated")
	}
	t.Cleanup(closeChrome)
	waitColdOutlook(t, 10*time.Second, "isolated Chrome DevTools port", func() bool {
		data, err := os.ReadFile(portFile)
		if err != nil {
			return false
		}
		first, rest, _ := strings.Cut(string(data), "\n")
		port, _ = strconv.Atoi(first)
		return port > 0 && strings.HasPrefix(rest, "/devtools/browser/")
	})
	return port, closeChrome
}

// The browser connects only to this proxy. Allowed HTTPS hosts all tunnel to
// the fixed loopback test server. Other addresses are rejected without DNS.
func coldOutlookLoopbackProxy(t *testing.T, address string) *httptest.Server {
	t.Helper()
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || (r.Host != "outlook.live.com:443" &&
			r.Host != "login.microsoftonline.com:443" && r.Host != "login.live.com:443" && r.Host != "account.live.com:443") {
			http.Error(w, "test proxy denied", http.StatusForbidden)
			return
		}
		upstream, err := net.DialTimeout("tcp", address, 2*time.Second)
		if err != nil {
			http.Error(w, "test TLS endpoint unavailable", http.StatusBadGateway)
			return
		}
		defer upstream.Close()
		client, buffered, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		if _, err := buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil || buffered.Flush() != nil {
			return
		}
		done := make(chan struct{})
		go func() {
			_, _ = io.Copy(upstream, buffered)
			_ = upstream.Close()
			close(done)
		}()
		_, _ = io.Copy(client, upstream)
		_ = client.Close()
		<-done
	}))
	t.Cleanup(proxy.Close)
	return proxy
}

type coldOutlookWeb struct {
	t      *testing.T
	mu     sync.Mutex
	visits []string
}

func (fixture *coldOutlookWeb) serve(w http.ResponseWriter, r *http.Request) {
	fixture.mu.Lock()
	defer fixture.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if r.Host == "outlook.live.com" && r.URL.Path == "/cold-worker-fixture" && r.Method == http.MethodGet {
		_, _ = io.WriteString(w, `<!doctype html><main id="fixture-network">Loopback TLS ready</main>`)
		return
	}
	if r.URL.Path == "/favicon.ico" && r.Method == http.MethodGet {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	switch {
	case r.Host == "outlook.live.com" && r.URL.Path == "/mail/" && r.URL.Query().Get("prompt") == "select_account" && r.Method == http.MethodGet:
		fixture.visits = append(fixture.visits, "entry")
		// Outlook's selector loads before its script redirects to Microsoft sign-in.
		_, _ = fmt.Fprintf(w, `<!doctype html><title>Outlook</title><script>
setTimeout(() => location.replace(%q), %d)
</script>`, coldOutlookAuthorize, coldOutlookRedirectTime.Milliseconds())
	case r.Host == "login.microsoftonline.com" && r.URL.Path == "/common/oauth2/v2.0/authorize" && r.Method == http.MethodGet:
		fixture.visits = append(fixture.visits, "authorize")
		_, _ = io.WriteString(w, `<!doctype html><form method="post" action="/common/login" target="_top">
<input id="i0116" name="loginfmt" type="email" autocomplete="username" required>
<input id="i0118" name="passwd" type="password" aria-hidden="true" style="opacity:0;position:absolute;left:-1000px">
<input id="idSIButton9" type="submit" value="Next"></form>`)
	case r.Host == "login.microsoftonline.com" && r.URL.Path == "/common/login" && r.Method == http.MethodPost:
		if err := r.ParseForm(); err != nil || r.Form.Get("loginfmt") != coldOutlookMailEmail || r.Form.Get("passwd") != "" {
			fixture.t.Error("Microsoft email form did not receive only the requested email")
			http.Error(w, "wrong email", http.StatusBadRequest)
			return
		}
		fixture.visits = append(fixture.visits, "email")
		hint := url.QueryEscape(coldOutlookMailEmail)
		http.Redirect(w, r, coldOutlookConsumerURL+"&username="+hint+"&login_hint="+hint, http.StatusSeeOther)
	case r.Host == "login.live.com" && r.URL.Path == "/oauth20_authorize.srf" && r.Method == http.MethodGet:
		fixture.visits = append(fixture.visits, "consumer-authorize")
		_, _ = fmt.Fprintf(w, `<!doctype html><div data-testid="identityBanner" id="identityBadge"><div id="bannerText">%s</div></div>
<form data-testid="passwordEntryForm" method="post" action="/ppsecure/post.srf" target="_top">
<input id="passwordEntry" name="passwd" type="password" required>
<button data-testid="primaryButton" type="submit" style="display:block;margin-top:120vh">Sign in</button></form>`, coldOutlookMailEmail)
	case r.Host == "login.live.com" && r.URL.Path == "/ppsecure/post.srf" && r.Method == http.MethodPost:
		if err := r.ParseForm(); err != nil || r.Form.Get("passwd") != coldOutlookPassword {
			fixture.t.Error("Consumer Microsoft password form did not receive the exact requested password")
			http.Error(w, "wrong test password", http.StatusBadRequest)
			return
		}
		fixture.visits = append(fixture.visits, "password")
		http.Redirect(w, r, coldOutlookChallenge, http.StatusSeeOther)
	case r.Host == "account.live.com" && r.URL.Path == "/proofs/Add" && r.Method == http.MethodGet:
		fixture.visits = append(fixture.visits, "challenge")
		_, _ = io.WriteString(w, `<!doctype html><h1>Add email</h1><form method="post"><input id="iProofEmail" type="email" required><input id="idSIButton9" type="submit"></form>`)
	default:
		fixture.t.Errorf("unexpected browser request in Outlook fixture: %s %s%s", r.Method, r.Host, r.URL.Path)
		http.NotFound(w, r)
	}
}

type coldOutlookKeyPouch struct {
	t           *testing.T
	cdp         *coldOutlookCDP
	browserPort int
	profileID   string
	mu          sync.Mutex
	publicKey   ed25519.PublicKey
	deviceID    string
	nonces      map[string]bool
	requests    []string
	opened      int
}

func (fixture *coldOutlookKeyPouch) serve(w http.ResponseWriter, r *http.Request) {
	fixture.mu.Lock()
	defer fixture.mu.Unlock()
	if r.Method != http.MethodPost {
		fixture.t.Error("unexpected method for KeyPouch device request")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == "/api/ant/device/pair" {
		var pair struct {
			Key string `json:"public_key"`
		}
		if err := json.NewDecoder(r.Body).Decode(&pair); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		key, err := base64.RawURLEncoding.DecodeString(pair.Key)
		if err != nil || len(key) != ed25519.PublicKeySize {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		fixture.publicKey = ed25519.PublicKey(key)
		digest := sha256.Sum256(key)
		fixture.deviceID = base64.RawURLEncoding.EncodeToString(digest[:])
		hexPart := strings.ToUpper(hex.EncodeToString(digest[:5]))
		_ = json.NewEncoder(w).Encode(map[string]string{"device_id": fixture.deviceID, "fingerprint": hexPart[:5] + "-" + hexPart[5:]})
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, 4096))
	hash := sha256.Sum256(body)
	nonce := r.Header.Get("X-Ant-Nonce")
	signedMessage := strings.Join([]string{"ANT1", r.Header.Get("X-Ant-Time"), nonce, r.Method, r.URL.EscapedPath(), hex.EncodeToString(hash[:])}, "\n")
	signature, decodeErr := base64.RawURLEncoding.DecodeString(r.Header.Get("X-Ant-Signature"))
	if err != nil || decodeErr != nil || len(fixture.publicKey) != ed25519.PublicKeySize || r.Header.Get("X-Ant-Device") != fixture.deviceID ||
		nonce == "" || fixture.nonces[nonce] || !ed25519.Verify(fixture.publicKey, []byte(signedMessage), signature) {
		fixture.t.Error("invalid signature or replayed nonce in KeyPouch fixture")
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	fixture.nonces[nonce] = true
	operation, valid := strings.CutPrefix(r.URL.Path, "/api/ant/device/instance-opens/"+coldOutlookTicket+"/")
	if !valid {
		fixture.t.Error("incorrect ticket in KeyPouch fixture")
		http.NotFound(w, r)
		return
	}
	fixture.requests = append(fixture.requests, operation)

	switch operation {
	case "claim":
		// Return the active assignment even on replay to exercise the actual
		// extension's deduplication, independent of server-side ticket state.
		_ = json.NewEncoder(w).Encode(keyPouchOpenClaim{
			Action: "create-open", RecordID: coldOutlookRecord, Email: coldOutlookRecordEmail,
			GroupID: 1, GroupName: "original-group", OpenOutlook: true, OutlookCredentials: true,
		})
	case "outlook-credentials":
		var request struct {
			Profile string `json:"profile_id"`
			Record  int64  `json:"record_id"`
			Email   string `json:"email"`
		}
		if err := json.Unmarshal(body, &request); err != nil || request.Profile != fixture.profileID ||
			request.Record != coldOutlookRecord || request.Email != coldOutlookRecordEmail {
			fixture.t.Error("credential request was not bound to the test record and profile")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		worker, err := findColdOutlookTarget(fixture.browserPort, "service_worker", fixture.cdp.workerURL)
		if err != nil || worker == "" || fixture.cdp.readyReplies.Load() != int32(fixture.opened+1) {
			fixture.t.Error("credential request preceded the live worker's verified readiness reply")
			w.WriteHeader(http.StatusConflict)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"record_id": coldOutlookRecord, "outlook_email": coldOutlookMailEmail, "password": coldOutlookPassword})
	case "complete":
		var receipt struct {
			Profile string `json:"profile_id"`
			Opened  bool   `json:"opened"`
		}
		if err := json.Unmarshal(body, &receipt); err != nil || receipt.Profile != fixture.profileID || !receipt.Opened {
			fixture.t.Error("incorrect open receipt from the Outlook fixture")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		fixture.opened++
		_, _ = io.WriteString(w, "{}")
	case "fail":
		var receipt struct{ Reason string }
		_ = json.Unmarshal(body, &receipt)
		fixture.t.Errorf("Ant reported an unsuccessful Outlook open: %q", receipt.Reason)
		_, _ = io.WriteString(w, "{}")
	default:
		fixture.t.Errorf("unexpected KeyPouch operation: %s", operation)
		http.NotFound(w, r)
	}
}

type coldOutlookCDP struct {
	t                *testing.T
	upstream         string
	workerURL        string
	activatedStopped atomic.Bool
	activatedRunning atomic.Bool
	readyReplies     atomic.Int32
}

func newColdOutlookCDP(t *testing.T, upstream int, workerURL string) (*coldOutlookCDP, int) {
	t.Helper()
	fixture := &coldOutlookCDP{t: t, workerURL: workerURL, upstream: fmt.Sprintf("127.0.0.1:%d", upstream)}
	server := httptest.NewServer(fixture)
	t.Cleanup(server.Close)
	return fixture, server.Listener.Addr().(*net.TCPAddr).Port
}

func (fixture *coldOutlookCDP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/json/version" {
		versionBody, err := cdpGetEndpointBody(coldOutlookDebugPort(fixture.upstream), "/json/version")
		var version cdpBrowserVersion
		if err != nil || json.Unmarshal(versionBody, &version) != nil {
			fixture.t.Error("failed to get Chrome's actual debugging URL")
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		version.WebSocketDebuggerUrl = strings.Replace(version.WebSocketDebuggerUrl, fixture.upstream, r.Host, 1)
		_ = json.NewEncoder(w).Encode(version)
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/devtools/page/") {
		proxy := httputil.NewSingleHostReverseProxy(&url.URL{Scheme: "http", Host: fixture.upstream})
		direct := proxy.Director
		proxy.Director = func(request *http.Request) {
			direct(request)
			request.Host = fixture.upstream
		}
		proxy.ServeHTTP(w, r)
		return
	}

	browserSocket, err := cdpDialWebSocket("ws://" + fixture.upstream + r.URL.Path)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer browserSocket.Close()
	upgrader := websocket.Upgrader{}
	client, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer client.Close()

	// Observe actual DevTools traffic without suppressing or changing any
	// page message. The reply counted here is Chrome's real extension result.
	var readyID atomic.Int64
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer client.Close()
		for {
			kind, frame, err := browserSocket.ReadMessage()
			if err != nil {
				return
			}
			fixture.observe(frame, readyID.Load())
			if client.WriteMessage(kind, frame) != nil {
				return
			}
		}
	}()
	handoff := false
	for {
		kind, frame, err := client.ReadMessage()
		if err != nil {
			break
		}
		var command cdpMessage
		if json.Unmarshal(frame, &command) == nil {
			if command.Method == "Page.navigate" {
				handoff = command.Params["url"] == coldOutlookHandoff
			}
			if handoff && command.Method == "Runtime.callFunctionOn" {
				source, _ := command.Params["functionDeclaration"].(string)
				ready := strings.Contains(source, "waitForOutlookLoginWorker")
				if ready {
					readyID.Store(int64(command.Id))
				}
			}
		}
		if browserSocket.WriteMessage(kind, frame) != nil {
			break
		}
	}
	_ = browserSocket.Close()
	<-done
}

func coldOutlookDebugPort(address string) int {
	_, raw, _ := net.SplitHostPort(address)
	port, _ := strconv.Atoi(raw)
	return port
}

func (fixture *coldOutlookCDP) observe(frame []byte, readyID int64) {
	var event struct {
		ID     int64  `json:"id"`
		Method string `json:"method"`
		Result struct {
			Result struct {
				Value bool
			}
			ExceptionDetails json.RawMessage
		}
		Params struct {
			Versions []struct {
				ScriptURL     string
				Status        string
				RunningStatus string
			}
		}
	}
	if json.Unmarshal(frame, &event) != nil {
		// Other Runtime results may contain non-boolean values.
		return
	}
	if readyID > 0 && event.ID == readyID && event.Result.Result.Value && len(event.Result.ExceptionDetails) == 0 {
		fixture.readyReplies.Add(1)
	}
	if event.Method == "ServiceWorker.workerVersionUpdated" {
		for _, version := range event.Params.Versions {
			if version.ScriptURL != fixture.workerURL {
				continue
			}
			fixture.t.Logf("Chrome worker state %s %s (%s)", version.Status, version.RunningStatus, filepath.Base(version.ScriptURL))
			if version.Status != "activated" {
				continue
			}
			if version.RunningStatus == "stopped" {
				fixture.activatedStopped.Store(true)
			}
			if version.RunningStatus == "running" {
				fixture.activatedRunning.Store(true)
			}
		}
	}
}

func coldOutlookTarget(t *testing.T, port int, targetType, address string) string {
	t.Helper()
	id, err := findColdOutlookTarget(port, targetType, address)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func findColdOutlookTarget(port int, targetType, address string) (string, error) {
	list, err := cdpBrowserCallResult(port, "Target.getTargets", nil)
	if err != nil {
		return "", err
	}
	targets, ok := list["targetInfos"].([]any)
	if !ok {
		return "", fmt.Errorf("Chrome did not return a complete target list")
	}
	for _, item := range targets {
		target, _ := item.(map[string]any)
		if target["type"] == targetType && target["url"] == address {
			id, _ := target["targetId"].(string)
			return id, nil
		}
	}
	return "", nil
}

func coldOutlookNewPage(t *testing.T, port int, address string) (string, func()) {
	t.Helper()
	target, err := cdpBrowserCallResult(port, "Target.createTarget", map[string]any{"url": address, "background": true})
	if err != nil {
		t.Fatal(err)
	}
	id, _ := target["targetId"].(string)
	if id == "" {
		t.Fatal("Chrome did not supply an inspection page ID")
	}
	return id, func() {
		_, _ = cdpBrowserCallResult(port, "Target.closeTarget", map[string]any{"targetId": id})
	}
}

func coldOutlookPage(t *testing.T, ctx context.Context, port int, id string) (gptSessionCall, func()) {
	t.Helper()
	page, closePage, err := chatGPTCDP(ctx, chatGPTPageTarget{Socket: fmt.Sprintf("ws://127.0.0.1:%d/devtools/page/%s", port, url.PathEscape(id))})
	if err != nil {
		t.Fatal(err)
	}
	return page, closePage
}

func checkColdOutlookTransport(t *testing.T, port int) {
	t.Helper()
	id, closeTarget := coldOutlookNewPage(t, port, "https://outlook.live.com/cold-worker-fixture")
	defer closeTarget()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	page, closePage := coldOutlookPage(t, ctx, port, id)
	defer closePage()
	if _, err := waitGPTSessionValue(ctx, page, `document.querySelector('#fixture-network')?.textContent === 'Loopback TLS ready' || null`, true); err != nil {
		t.Fatal("Chrome could not reach the Outlook TLS fixture through the loopback-only proxy")
	}
}

func observeColdOutlookWorker(t *testing.T, port int, registrationReady func() bool, legacy bool) {
	t.Helper()
	id, closeTarget := coldOutlookNewPage(t, port, "chrome://version/")
	defer closeTarget()
	ctx, cancel := context.WithTimeout(context.Background(), 16*time.Second)
	defer cancel()
	page, closePage := coldOutlookPage(t, ctx, port, id)
	defer closePage()
	if err := navigateGPTSession(page, coldOutlookHandoff); err != nil {
		t.Fatal(err)
	}
	holder, err := waitGPTSessionValue(ctx, page, fmt.Sprintf(`location.href === %q && chrome.runtime?.id === %q && chrome.runtime || null`, coldOutlookHandoff, browser.OutlookLoginExtensionID), false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := page("ServiceWorker.enable", nil); err != nil {
		t.Fatal(err)
	}
	waitColdOutlook(t, 3*time.Second, "expected extension registration states", func() bool {
		if _, err := page("Runtime.evaluate", map[string]any{"expression": "true"}); err != nil {
			t.Fatal(err)
		}
		return registrationReady()
	})
	if legacy {
		const oldProbe = `async function () {
			return await Promise.race([
				chrome.runtime.sendMessage({type:'start-outlook-login'}).then(() => 'reply', () => 'rejected'),
				new Promise(resolve => setTimeout(() => resolve('timeout'), 10000)),
			])
		}`
		reply, err := page("Runtime.callFunctionOn", map[string]any{
			"objectId": holder["objectId"], "functionDeclaration": oldProbe,
			"awaitPromise": true, "returnByValue": true,
		})
		value, _ := reply["result"].(map[string]any)
		if err != nil || value["value"] != "timeout" {
			t.Fatalf("legacy runtime channel did not reproduce the no-reply fault: result=%v, err=%v", value["value"], err)
		}
	}
}

func observeColdOutlookChallenge(t *testing.T, port int) {
	t.Helper()
	id := coldOutlookTarget(t, port, "page", coldOutlookChallenge)
	if id == "" {
		t.Fatal("the Outlook tab left the Add email challenge")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	page, closePage := coldOutlookPage(t, ctx, port, id)
	defer closePage()
	const evidence = `document.readyState === 'complete' && location.href === "https://account.live.com/proofs/Add" && document.querySelector('#iProofEmail')?.value === '' || null`
	if _, err := waitGPTSessionValue(ctx, page, evidence, true); err != nil {
		t.Fatal("missing untouched Add email field in the real Chrome tab")
	}
}
