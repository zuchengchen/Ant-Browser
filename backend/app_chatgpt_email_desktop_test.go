package backend

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/launchcode"
)

// Exercise the extension HTTP entry point with a real encrypted desktop vault,
// but no paired device and no server available to accept the password.
func TestChatGPTEmailSetupWritesDesktopBeforeSync(t *testing.T) {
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
	created := c.Request("POST", "/api/records", `{"group_id":1,"username":"owner@example.test","password":"old-fixture","fields":{}}`)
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
	cached := localGPTCredential{Site: p.Site, RecordID: p.ID, Email: p.Email, Password: p.Password}
	if err = app.saveLocalGPTCredential("target", cached); err != nil {
		t.Fatal(err)
	}
	before := c.Status().Pending
	const password = "new-local-fixture"
	bridge := launchcode.NewTestHandler(launchcode.NewLaunchServer(nil, app, nil, 0))
	type applyReply struct {
		OK, LocalReady, LocalSaved, LocalCommitted, Pending, Updated bool
		RecordUID                                                    string
		Version                                                      int64
	}
	post := func(checkOnly bool, uid string, version int64, password, totp string, want int) applyReply {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"site": p.Site, "email": p.Email, "recordId": p.ID,
			"checkOnly": checkOnly, "recordUid": uid, "version": version, "password": password, "totpSecret": totp})
		req := httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/applied", bytes.NewReader(body))
		out := httptest.NewRecorder()
		bridge.ServeHTTP(out, req)
		var result applyReply
		if out.Code != want || json.Unmarshal(out.Body.Bytes(), &result) != nil ||
			password != "" && strings.Contains(out.Body.String(), password) {
			t.Fatalf("unexpected apply HTTP status %d, expected %d", out.Code, want)
		}
		return result
	}
	ready := post(true, "", 0, "", "", 200)
	if !ready.OK || !ready.LocalReady || ready.LocalSaved || ready.RecordUID != p.UID ||
		ready.Version != rec.Version || c.Status().Pending != before {
		t.Fatal("binding preflight changed data or failed to confirm identity")
	}
	result := post(false, ready.RecordUID, ready.Version, password, "", 200)
	if !result.OK || !result.LocalSaved || !result.LocalCommitted || !result.Pending || result.Updated {
		t.Fatalf("unexpected local receipt: %+v", result)
	}
	stale := post(false, ready.RecordUID, ready.Version, "stale-fixture", "", 409)
	if stale.LocalSaved || stale.OK || stale.LocalCommitted {
		t.Fatal("stale result overwrote newer credentials")
	}
	if check := post(true, ready.RecordUID, 0, password, "", 200); !check.LocalReady || !check.Pending {
		t.Fatal("cannot recheck the committed pending credential without syncing")
	}
	if got, err := c.Profile(rec.ID); err != nil || got.Password != password || c.Status().Pending != before+1 {
		t.Fatal("password not immediately available in the desktop record and queue")
	}
	if got, err := app.readLocalGPTCredential("target"); err != nil || got == nil || got.Password != password || got.LoginSecretsPending {
		t.Fatal("instance did not update or scheduled a duplicate upload")
	}
}
