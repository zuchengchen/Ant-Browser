package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/launchcode"
)

// Exercise a storage.session grant with an unlocked, offline desktop replica.
func TestGPTLoginWritebackExtensionOriginAndOneUse(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	const uid = "0123456789abcdef0123456789abcdef"
	cursor := store.DesktopCursor{Database: uid, Generation: uid, Seq: 2, Token: uid}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/login":
			w.Header().Set("X-Key-User", uid)
			http.SetCookie(w, &http.Cookie{Name: "km_session", Value: "synthetic"})
			io.WriteString(w, `{"user":{"id":7,"username":"fixture"},"csrf":"synthetic"}`)
		case "/api/events":
			w.WriteHeader(http.StatusNoContent)
		case "/api/desktop/pull":
			var batch store.DesktopBatch
			if json.NewDecoder(r.Body).Decode(&batch) != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			page := store.DesktopPage{Cursor: cursor}
			if batch.Cursor.Seq == 0 {
				page.Changes = []store.DesktopChange{
					{Seq: 1, Token: strings.Repeat("1", 32), Kind: "users", ID: "7", UID: strings.Repeat("2", 32), Data: json.RawMessage(`{"id":7,"username":"fixture","totp_enabled":0,"disabled":0,"created_at":"2020-01-01T00:00:00Z","must_change_pw":0}`)},
					{Seq: 2, Token: uid, Kind: "grp", ID: "1", UID: strings.Repeat("3", 32), Data: json.RawMessage(`{"id":1,"name":"first","sort":1}`)},
				}
			}
			_ = json.NewEncoder(w).Encode(page)
		default:
			t.Errorf("unexpected upload to %s", r.URL.Path)
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer server.Close()
	t.Setenv("ANT_KEYPOUCH_URL", server.URL)
	c := app.keyDesktop()
	defer app.closeKeyDesktop()
	if r := c.Request("POST", "/api/login", "{}"); r.Status != 200 {
		t.Fatalf("test login status %d", r.Status)
	}
	for deadline := time.Now().Add(5 * time.Second); c.Status().Initializing && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if c.Status().State != "online" {
		t.Fatal("test replica not ready", c.Status().State)
	}
	if _, err := c.Control("pause", "{}"); err != nil {
		t.Fatal(err)
	}
	created := c.Request("POST", "/api/records", `{"group_id":1,"username":"owner@example.test","password":"old-fixture","totp_secret":"JBSWY3DPEHPK3PXP","fields":{}}`)
	var rec store.Record
	if created.Status != 201 || json.Unmarshal([]byte(created.Body), &rec) != nil {
		t.Fatalf("test record status %d", created.Status)
	}
	p, err := c.Profile(rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = c.Bind(rec.ID, p.UID, "target"); err != nil {
		t.Fatal(err)
	}
	cached := localGPTCredential{Site: p.Site, RecordID: p.ID, Email: p.Email, Password: p.Password, TOTPSecret: p.TOTPSecret}
	if err = app.saveLocalGPTCredential("target", cached); err != nil {
		t.Fatal(err)
	}
	before := c.Status().Pending
	const origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	app.launchServer = launchcode.NewLaunchServer(nil, app, app.browserMgr, 19876)
	app.launchServer.SetAPIAuthConfig(launchcode.APIAuthConfig{Enabled: true, APIKey: "fixture-key"})
	bridge := launchcode.NewTestHandler(app.launchServer)
	browser := app.browserMgr.Profiles["target"]
	browser.Running = true
	browser.DebugPort = 39567
	browser.ProfileName = p.Email
	issue := func() string {
		app.browserMgr.Mutex.Lock()
		defer app.browserMgr.Mutex.Unlock()
		out, ok := app.issueGPTLoginLocked(context.Background(), "target", browser.DebugPort, origin, cached).(map[string]any)
		if !ok || out["port"] != 19876 {
			t.Fatal("desktop grant unavailable")
		}
		return out["grant"].(string)
	}
	grant := issue()
	post := func(origin, grant, attempt, result string, want int) launchcode.GPTLoginReply {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"grant": grant, "attempt": attempt, "email": p.Email, "result": result})
		req := httptest.NewRequest("POST", "/gpt-login/receipt", bytes.NewReader(body))
		req.Host = "127.0.0.1:19876"
		req.RemoteAddr = "127.0.0.1:27895"
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "application/json")
		out := httptest.NewRecorder()
		bridge.ServeHTTP(out, req)
		if out.Code != want || strings.Contains(out.Body.String(), p.Password) || strings.Contains(out.Body.String(), grant) {
			t.Fatalf("invalid response or sensitive output: %d, want %d", out.Code, want)
		}
		var got launchcode.GPTLoginReply
		if want == 200 && json.Unmarshal(out.Body.Bytes(), &got) != nil {
			t.Fatal("bad callback response")
		}
		return got
	}
	post("https://example.test", grant, "", "", 403)
	post("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", grant, "", "", 403)
	post(origin, strings.Repeat("0", 64), "", "", 403)
	attempt := post(origin, grant, "", "", 200).Attempt
	if attempt == "" {
		t.Fatal("missing attempt")
	}
	if !post(origin, grant, attempt, "success", 200).LocalSaved {
		t.Fatal("missing local receipt")
	}
	post(origin, grant, attempt, "rejected", 409)
	read := c.Request("GET", fmt.Sprintf("/api/records/%d", rec.ID), "")
	if read.Status != 200 || json.Unmarshal([]byte(read.Body), &rec) != nil || rec.LoginStatus != "success" || rec.LoggedIn || rec.Refunded || c.Status().Pending != before+1 {
		t.Fatal("login report not isolated to a single desktop edit")
	}
	for _, step := range []struct {
		verdict string
		invalid bool
	}{
		{"totp_rejected", true},
		{"success", true},
		{"totp_verified", false},
	} {
		token := post(origin, grant, "", "", 200).Attempt
		if !post(origin, grant, token, step.verdict, 200).LocalSaved {
			t.Fatal("missing local receipt", step.verdict)
		}
		// A false flag is omitted from the wire format, so parse into a fresh value.
		var updated store.Record
		read := c.Request("GET", fmt.Sprintf("/api/records/%d", rec.ID), "")
		if read.Status != 200 || json.Unmarshal([]byte(read.Body), &updated) != nil ||
			updated.TotpInvalid != step.invalid || updated.LoginStatus != "success" || c.Status().Pending != before+1 {
			t.Fatal("unexpected local marker or sync status", step.verdict)
		}
	}
	second := post(origin, grant, "", "", 200).Attempt
	nextGrant := issue()
	post(origin, grant, second, "rejected", 403)
	post(origin, nextGrant, second, "rejected", 409)
	browser.Running = false
	post(origin, nextGrant, "", "", 409)
	browser.Running = true
	if err := app.launchServer.Stop(); err != nil {
		t.Fatal(err)
	}
	post(origin, nextGrant, "", "", 403)
}
