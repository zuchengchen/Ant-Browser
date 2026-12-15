package keydesk

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func mofaFlag(v bool) *bool { return &v }

func TestMofaSchedulingBoundReadback(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		flag   *bool
		want   string
	}{
		{"active", 200, mofaFlag(true), "confirmed"},
		{"closed", 200, mofaFlag(false), "confirmed"},
		{"blocked", 200, nil, "confirmed"},
		{"old server", 404, mofaFlag(true), "local"},
		{"version conflict", 409, mofaFlag(true), "conflict"},
		{"source unavailable", 503, mofaFlag(false), "local"},
		{"malformed receipt", 200, mofaFlag(true), "local"},
		{"wrong identity", 200, mofaFlag(true), "local"},
		{"changed during readback", 200, mofaFlag(true), "conflict"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, cred := loginFixture(t)
			f.exec("UPDATE record SET schedulable=1 WHERE id=1")
			if tc.flag != nil && *tc.flag {
				f.exec("UPDATE record SET schedulable=0 WHERE id=1")
			}
			f.exec("UPDATE record SET username=?,schedulable=0 WHERE id=2", cred.Email)
			f.exec("CREATE TEMP TABLE prior AS SELECT version,password,totp_secret,refunded,prefix FROM record WHERE id=1")
			events := 0
			c.emit = func(name string, value any) {
				if name == "key:change" {
					events++
				}
			}
			c.status.State = "online"
			c.auth.CSRF = "csrf"
			c.auth.Cookie = "session"
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				cookie, err := r.Cookie("km_session")
				if r.Method != "POST" || r.URL.Path != "/api/records/1/refresh-scheduling" || r.Header.Get("X-CSRF-Token") != "csrf" || err != nil || cookie.Value != "session" {
					t.Error("unexpected request")
				}
				var request map[string]any
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request) != 3 || request["email"] != cred.Email || request["version"] != float64(1) {
					t.Error("missing request binding")
				}
				// Must already be visible in the real encrypted record before the response.
				got, err := c.v.st.GetRecord(context.Background(), 1, false)
				if err != nil || got.SchedulableKnown != (tc.flag != nil) || got.Schedulable != (tc.flag != nil && *tc.flag) {
					t.Error("missing local projection")
				}
				if tc.name == "changed during readback" {
					c.mu.Lock()
					_, err := c.v.db.Exec("UPDATE record SET username='changed@example.invalid',schedulable=0 WHERE id=1")
					c.mu.Unlock()
					if err != nil {
						t.Error(err)
					}
				}
				w.WriteHeader(tc.status)
				if tc.name == "malformed receipt" {
					w.Write([]byte("{}"))
					return
				}
				if tc.name == "wrong identity" {
					request["uid"] = "another"
				}
				json.NewEncoder(w).Encode(map[string]any{"id": 1, "uid": request["uid"], "schedulable_known": tc.flag != nil, "schedulable": tc.flag != nil && *tc.flag})
			}))
			defer server.Close()
			c.http = server.Client()
			c.site = server.URL
			ctx := context.Background()
			b := c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
			if got := b.SaveScheduling(ctx, tc.flag); got != tc.want || calls.Load() != 1 || events != 1 {
				t.Fatal("receipt", got, "calls", calls.Load(), "events", events)
			}
			f.check(`NOT EXISTS(SELECT 1 FROM desk_pending) AND EXISTS(SELECT 1 FROM record r,prior p WHERE id=1
				AND p.version=r.version AND p.password=r.password AND p.totp_secret=r.totp_secret AND p.refunded=r.refunded AND p.prefix=r.prefix)
				AND EXISTS(SELECT 1 FROM record WHERE id=2 AND schedulable=0)`)
			if tc.name == "changed during readback" {
				f.check("EXISTS(SELECT 1 FROM record WHERE id=1 AND username='changed@example.invalid' AND schedulable IS NULL)")
			}
		})
	}
}

func TestMofaSchedulingRefusesChangedBindings(t *testing.T) {
	for _, tc := range []struct{ name, setup string }{
		{"retargeted", "UPDATE desk_links SET profile='different'"},
		{"reused id", "UPDATE desk_links SET uid='different'"},
		{"duplicate link", "INSERT INTO desk_links VALUES(2,'duplicate','linked')"},
		{"renamed", "UPDATE record SET username='new@example.invalid' WHERE id=1"},
		{"deleted", "UPDATE record SET deleted_at='2026-01-01' WHERE id=1"},
		{"recovery", "INSERT INTO desk_kv VALUES('recovery','needed')"},
		{"conflict", `INSERT INTO desk_pending(op,kind,id,uid) VALUES('pending','record','1','uid');
			INSERT INTO desk_conflict(op) VALUES('pending')`},
		{"disk error", "CREATE TRIGGER reject_state BEFORE UPDATE ON record BEGIN SELECT RAISE(ABORT,'fixture'); END"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, cred := loginFixture(t)
			ctx := context.Background()
			if c.MofaBinding(ctx, "linked", "https://wrong.example.test", cred.Email, 1) != nil {
				t.Fatal("accepted foreign site")
			}
			b := c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
			if b == nil {
				t.Fatal("fixture has no binding")
			}
			f.exec(tc.setup)
			if got := b.SaveScheduling(ctx, mofaFlag(true)); got != "unconfirmed" {
				t.Fatal(got)
			}
			f.check("EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable IS NULL)")
		})
	}
}

func TestMofaSchedulingPreservesNewerStateAndLocalEdits(t *testing.T) {
	c, f, cred := loginFixture(t)
	ctx := context.Background()
	b := c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
	f.exec("UPDATE record SET schedulable=0,version=version+1 WHERE id=1")
	if got := b.SaveScheduling(ctx, mofaFlag(true)); got != "conflict" {
		t.Fatalf("stale observation: %s", got)
	}
	f.check("EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable=0)")
	b = c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
	if err := f.beginLocalWrite(false); err != nil {
		t.Fatal(err)
	}
	f.exec("UPDATE record SET prefix='new-local-value',version=version+1 WHERE id=1")
	f.exec(resetContext)
	c.status.State = "online"
	if got := b.SaveScheduling(ctx, mofaFlag(true)); got != "local" {
		t.Fatalf("pending record: %s", got)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable=1 AND prefix='new-local-value')
		AND (SELECT count(*) FROM desk_pending)=1
		AND EXISTS(SELECT 1 FROM desk_pending WHERE id='1' AND json_extract(next,'$.schedulable')=0
			AND json_extract(next,'$.prefix')='new-local-value')`)
}
