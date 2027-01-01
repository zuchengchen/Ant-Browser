package keydesk

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

func requireDesktopProfileDenied(t *testing.T, c *Client, uid string) {
	t.Helper()
	if s, err := c.Control("localLoginStatus", `{"id":"1"}`); err == nil || s != "" {
		t.Fatal("unavailable vault disclosed local login status")
	}
	if batch, err := c.BeginOpenBatch(nil); batch != "" || !errors.Is(err, errSession) {
		t.Fatal("unavailable vault accepted a batch")
	}
	if p, err := c.Profile(1); !errors.Is(err, errSession) || p != (Profile{}) {
		t.Fatal("unavailable vault disclosed profile data")
	}
	if links, err := c.Links(); !errors.Is(err, errSession) || len(links) != 0 {
		t.Fatal("unavailable vault disclosed profile links")
	}
	if err := c.Bind(1, uid, "unauthorized-profile"); !errors.Is(err, errSession) {
		t.Fatal("unavailable vault accepted a binding", err)
	}
}

func TestLocalLoginStatusIsBoundReadOnlyAndDoesNotExtendSession(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("AppData", dir)
	t.Setenv("HOME", dir)
	f := testRecovery(t)
	f.exec("DELETE FROM desk_kv WHERE key='recovery'")
	c := &Client{ctx: context.Background(), v: f.vault, site: "https://site.example.invalid", installation: dir}
	c.status.State = "offline"
	read := func(want string) {
		t.Helper()
		s, err := c.Control("localLoginStatus", `{"id":"1"}`)
		if err != nil || s != want || !c.lastUse.IsZero() {
			t.Fatal("unexpected local status, extra fields, or idle timer changed", err)
		}
	}
	local := keypouch.LocalGPTCredential{
		Email: "one@example.invalid", Site: c.site, RecordID: 1,
		Password: "private fixture", RawInfo: "private fixture", LoginSecretsPending: true,
	}
	save := func() {
		t.Helper()
		if err := keypouch.SaveLocalGPTCredential(dir, "linked", local); err != nil {
			t.Fatal(err)
		}
	}
	save()
	f.exec("UPDATE record SET username=? WHERE id=1", local.Email)
	read("{}")
	f.exec("INSERT INTO desk_links SELECT 1,uid,'linked' FROM desktop_head WHERE kind='record' AND id='1'")
	read(`{"hasPassword":true,"hasTOTP":false}`)
	local.TOTPSecret = "fixture"
	save()
	read(`{"hasPassword":true,"hasTOTP":true}`)
	c.site = "https://other.example.invalid"
	read("{}")
	c.site = local.Site
	f.exec("UPDATE record SET username='other@example.invalid' WHERE id=1")
	read("{}")
	f.exec("UPDATE record SET username=? WHERE id=1", local.Email)
	local.LoginSecretsPending = false
	save()
	read("{}")
	local.LoginSecretsPending = true
	save()
	f.exec("UPDATE desk_links SET uid=? WHERE id=1", newID())
	read("{}")
	f.check("NOT EXISTS(SELECT 1 FROM desk_pending)")
}

func TestDesktopProfileMappingAndAtomicBinding(t *testing.T) {
	f := testRecovery(t)
	c := &Client{ctx: context.Background(), v: f.vault, site: "https://site.example.invalid", emit: func(string, any) {}}
	c.status.State = "recovery"
	requireDesktopProfileDenied(t, c, newID())
	f.exec("DELETE FROM desk_kv WHERE key='recovery'")
	c.status.State = "offline"

	var rawID int64
	for _, field := range f.st.ListFields(true) {
		if field.Role == store.RawInfoRole {
			rawID = field.ID
		}
	}
	if rawID == 0 {
		t.Fatal("missing raw information role")
	}
	f.exec("UPDATE record SET username=?,password=?,totp_secret=?,fields=? WHERE id=1",
		"account@example.invalid", "synthetic password", "SYNTHETIC", encode(map[string]string{fmt.Sprint(rawID): "synthetic raw"}))
	f.exec("UPDATE outlook_mailbox SET source_line=?, record_id=1, record_version=1, used_at=? WHERE id=9",
		"test@invalid.example----mailbox password\thttps://mail.example.invalid/", now())
	uid, _, err := store.DesktopHead(c.ctx, f.db, "record", "1")
	if err != nil || uid == "" {
		t.Fatal("record identity missing", err)
	}
	want := Profile{ID: 1, GroupID: 12, UID: uid, Site: c.site, Email: "account@example.invalid", GroupName: "test",
		Password: "synthetic password", TOTPSecret: "SYNTHETIC", RawInfo: "synthetic raw",
		OutlookEmail: "test@invalid.example", OutlookPassword: "mailbox password", EmailCodeURL: "https://mail.example.invalid/"}
	if p, err := c.Profile(1); err != nil || p != want {
		t.Fatal("profile does not match the selected record, field role, group and assigned mailbox", err)
	}
	if err := c.Bind(1, newID(), "wrong"); !errors.Is(err, store.ErrConflict) {
		t.Fatal("binding a stale record identity was allowed", err)
	}
	f.exec("CREATE TRIGGER reject_binding_event BEFORE INSERT ON desktop_event BEGIN SELECT RAISE(ABORT,'fixture'); END")
	if err := c.Bind(1, uid, "synthetic-profile"); err == nil {
		t.Fatal("incomplete binding was accepted")
	}
	f.check("NOT EXISTS(SELECT 1 FROM desk_links) AND NOT EXISTS(SELECT 1 FROM desk_pending)")
	f.exec("DROP TRIGGER reject_binding_event")
	for range 2 {
		if err := c.Bind(1, uid, "synthetic-profile"); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.Bind(1, uid, "replacement"); err == nil {
		t.Fatal("reassigned an existing profile")
	}
	f.check(`(SELECT count(*) FROM desktop_event WHERE user_id=7 AND device='test'
 AND json_extract(body,'$.type')='binding' AND json_extract(body,'$.entity')='1'
 AND json_extract(body,'$.uid')=(SELECT uid FROM desktop_head WHERE kind='record' AND id='1')
 AND json_extract(body,'$.profile')='synthetic-profile')=1`)
	f.check(`(SELECT count(*) FROM desk_pending WHERE kind='desktop_event')=1`)
	if links, err := c.Links(); err != nil || len(links) != 1 || links[1] != "synthetic-profile" || c.Status().Pending != 1 {
		t.Fatal("binding and pending queue diverged", err)
	}

	// Applying this device's own event after a restart must recover its link.
	// A second device receiving that same event keeps its own local mappings.
	var body string
	if err := f.db.QueryRow("SELECT body FROM desktop_event WHERE device=?", f.device).Scan(&body); err != nil {
		t.Fatal(err)
	}
	f.exec("DELETE FROM desk_links")
	for _, device := range []string{"other-device", f.device, f.device} {
		tx, err := f.db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		if err := f.handleEvent(tx, encode(map[string]string{"device": device, "body": body})); err != nil {
			_ = tx.Rollback()
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		links, err := c.Links()
		if err != nil || device != f.device && len(links) != 0 || device == f.device && (len(links) != 1 || links[1] != "synthetic-profile") {
			t.Fatal("binding replay crossed devices or failed to restore the original profile", err)
		}
	}
	f.check("(SELECT count(*) FROM desk_pending WHERE kind='desktop_event')=1")

	f.exec("UPDATE record SET deleted_at=? WHERE id=1", now())
	if p, err := c.Profile(1); err != nil || !p.Deleted || p.UID != uid {
		t.Fatal("soft delete lost record identity", err)
	}
	f.exec("UPDATE record SET deleted_at=NULL WHERE id=1")
	if p, err := c.Profile(1); err != nil || p != want {
		t.Fatal("restore changed binding identity", err)
	}
	f.exec("UPDATE desk_links SET uid=? WHERE id=1", newID())
	if p, err := c.Profile(1); err != nil || !p.Conflict || p.SyncConflict || p.OutlookEmail != "" {
		t.Fatal("numeric ID reuse must block handoff without reporting a sync conflict", err)
	}
	f.exec("UPDATE desk_links SET uid=? WHERE id=1", uid)
	op := newID()
	f.exec("INSERT INTO desk_pending(op,kind,id,uid,base,next) VALUES(?, 'record','1',?,'{}','{}')", op, uid)
	if p, err := c.Profile(1); err != nil || p != want {
		t.Fatal("a queued edit alone must leave the profile available", err)
	}
	f.exec("INSERT INTO desk_conflict(op,body,at) VALUES(?,'{}',?)", op, now())
	if p, err := c.Profile(1); err != nil || !p.Conflict || !p.SyncConflict || p.OutlookPassword != "" {
		t.Fatal("an unresolved record sync conflict must be identified and block handoff", err)
	}
	if p, err := c.Profile(2); err != nil || p.Conflict || p.SyncConflict || p.OutlookEmail != "" {
		t.Fatal("another record inherited the conflict or mailbox", err)
	}
	f.exec("DELETE FROM desk_conflict WHERE op=?", op)
	if p, err := c.Profile(1); err != nil || p != want {
		t.Fatal("resolving the sync conflict did not restore the original profile", err)
	}
	otherOp := newID()
	f.exec("INSERT INTO desk_pending(op,kind,id,uid,base,next) VALUES(?, 'outlook_mailbox','1',?,'{}','{}')", otherOp, newID())
	f.exec("INSERT INTO desk_conflict(op,body,at) VALUES(?,'{}',?)", otherOp, now())
	if p, err := c.Profile(1); err != nil || p != want {
		t.Fatal("a different entity with the same numeric ID must not block the record", err)
	}
}

// Prepare an already-synced, paused replica. Only the login/logout exchange
// is simulated. Client.open, device keys, encrypted SQL and locks are real.
func seedDesktopProfileVault(t *testing.T, dir, site string, userID int64) {
	t.Helper()
	keys, err := keypouch.OpenDesktopKeys(dir, "desktop-test", site, userID, "")
	if err != nil {
		t.Fatal(err)
	}
	v, err := openVault(keys, "", func(string, string, int64) {})
	if err != nil {
		t.Fatal(err)
	}
	defer v.close()
	f := recoveryFixture{vault: v, t: t}
	f.exec("INSERT INTO users(id,username,pw_hash,created_at) VALUES(?,?,'!offline',?)", userID, fmt.Sprintf("test-%d", userID), now())
	f.exec("INSERT INTO grp(id,name,sort) VALUES(12,'fixture',1)")
	f.exec("INSERT INTO record(id,username,group_id,created_at,updated_at) VALUES(1,?,12,?,?)", fmt.Sprintf("account-%d@example.invalid", userID), now(), now())
	cursor, err := v.st.DesktopCursor(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	f.exec("INSERT INTO desk_kv(key,value) VALUES('paused','1'),('cursor',?),('last',?)", encode(cursor), now())
}

func TestDesktopProfileLoginLockAndSiteIsolation(t *testing.T) {
	dir := t.TempDir()
	login := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" && r.URL.Path == "/api/logout" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != "POST" || r.URL.Path != "/api/login" || r.Header.Get("X-Key-Desktop") == "" {
			t.Errorf("unexpected request to local login fixture")
			http.Error(w, "unexpected", http.StatusBadRequest)
			return
		}
		var id int64
		if _, err := fmt.Fscan(r.Body, &id); err != nil || (id != 7 && id != 8) {
			http.Error(w, "invalid", http.StatusUnauthorized)
			return
		}
		w.Header().Set("X-Key-User", fmt.Sprintf("%032x", id))
		http.SetCookie(w, &http.Cookie{Name: "km_session", Value: "synthetic"})
		fmt.Fprintf(w, `{"user":{"id":%d,"username":"test-%d"},"csrf":"synthetic"}`, id, id)
	})
	first := httptest.NewServer(login)
	defer first.Close()
	second := httptest.NewServer(login)
	defer second.Close()
	client := func(site string) *Client {
		c := New(dir, "desktop-test", site, nil)
		t.Cleanup(c.Close)
		return c
	}
	signIn := func(c *Client, user int64) {
		t.Helper()
		if r := c.Request("POST", "/api/login", fmt.Sprint(user)); r.Status != 200 {
			t.Fatalf("login returned %d", r.Status)
		}
	}
	a := client(first.URL)
	requireDesktopProfileDenied(t, a, newID())
	seedDesktopProfileVault(t, dir, first.URL, 7)
	seedDesktopProfileVault(t, dir, first.URL, 8)
	signIn(a, 7)
	p, err := a.Profile(1)
	if err != nil || p.Site != first.URL || p.Email != "account-7@example.invalid" || p.UID == "" {
		t.Fatal("wrong account after login", err)
	}
	if err := a.Bind(1, p.UID, "first-profile"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Control("password", `{"next":"synthetic-unlock"}`); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Control("lock", ""); err != nil {
		t.Fatal(err)
	}
	requireDesktopProfileDenied(t, a, p.UID)
	if _, err := a.Control("unlock", `{"password":"invalid-unlock"}`); err == nil {
		t.Fatal("accepted wrong password")
	}
	requireDesktopProfileDenied(t, a, p.UID)
	unlock := func(c *Client) {
		t.Helper()
		if _, err := c.Control("unlock", `{"password":"synthetic-unlock"}`); err != nil {
			t.Fatal(err)
		}
		links, err := c.Links()
		if err != nil || links[1] != "first-profile" || len(links) != 1 || c.Status().Pending != 1 {
			t.Fatal("unlock lost queued binding", err)
		}
	}
	unlock(a)
	a.Close()
	requireDesktopProfileDenied(t, a, p.UID)
	b := client(second.URL)
	requireDesktopProfileDenied(t, b, p.UID)
	seedDesktopProfileVault(t, dir, second.URL, 7)
	signIn(b, 7)
	q, err := b.Profile(1)
	if err != nil || q.Site != second.URL || q.UID == p.UID {
		t.Fatal("site reused a record UID", err)
	}
	if links, err := b.Links(); err != nil || len(links) != 0 {
		t.Fatal("site reused a local binding", err)
	}
	if err := b.Bind(1, p.UID, "first-profile"); !errors.Is(err, store.ErrConflict) {
		t.Fatal("site accepted a foreign UID", err)
	}
	b.Close()
	a = client(first.URL)
	requireDesktopProfileDenied(t, a, p.UID)
	unlock(a)
	signIn(a, 8)
	if q, err := a.Profile(1); err != nil || q.Email != "account-8@example.invalid" || q.UID == p.UID {
		t.Fatal("login selected another user's vault", err)
	}
	if links, err := a.Links(); err != nil || len(links) != 0 {
		t.Fatal("second user inherited first user's binding", err)
	}
	type batchContextKey struct{}
	firstBatch, err := a.BeginOpenBatch(func(ctx context.Context) context.Context {
		return context.WithValue(ctx, batchContextKey{}, "first")
	})
	if err != nil {
		t.Fatal(err)
	}
	secondBatch, err := a.BeginOpenBatch(func(ctx context.Context) context.Context {
		return context.WithValue(ctx, batchContextKey{}, "second")
	})
	if err != nil {
		t.Fatal(err)
	}
	firstCtx, secondCtx := a.OpenBatchContext(firstBatch), a.OpenBatchContext(secondBatch)
	if firstCtx.Value(batchContextKey{}) != "first" || secondCtx.Value(batchContextKey{}) != "second" {
		t.Fatal("concurrent batches did not retain their own launch context")
	}
	a.CancelOpenBatch(firstBatch)
	a.CancelOpenBatch(firstBatch)
	if firstCtx.Err() == nil || a.OpenBatchContext(firstBatch) != nil || secondCtx.Err() != nil {
		t.Fatal("cancellation did not isolate the selected batch")
	}
	if r := a.Request("POST", "/api/logout", ""); r.Status != 204 {
		t.Fatal("logout failed")
	}
	if secondCtx.Err() == nil || a.OpenBatchContext(secondBatch) != nil {
		t.Fatal("logout left a batch active")
	}
	requireDesktopProfileDenied(t, a, p.UID)
	a.Close()
	a = client(first.URL)
	requireDesktopProfileDenied(t, a, p.UID)
	if _, err := a.Control("unlock", ""); !errors.Is(err, errSession) {
		t.Fatal("logout did not require reauthorization", err)
	}
	signIn(a, 7)
	unlock(a)
}
