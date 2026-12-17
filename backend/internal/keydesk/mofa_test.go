package keydesk

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
)

func mofaFlag(v bool) *bool { return &v }

func TestMofaSchedulingBoundReadback(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		flag   *bool
		want   string
	}{
		{"active", 200, mofaFlag(true), ""},
		{"closed", 200, mofaFlag(false), ""},
		{"blocked", 200, nil, ""},
		{"old server", 404, mofaFlag(true), "unavailable"},
		{"account not found", 404, mofaFlag(true), "retry"},
		{"version conflict", 409, mofaFlag(true), "retry"},
		{"source unavailable", 503, mofaFlag(false), "retry"},
		{"malformed receipt", 200, mofaFlag(true), "retry"},
		{"wrong identity", 200, mofaFlag(true), "retry"},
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
			storeMofaRemoteRecord(f)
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
			var upgraded atomic.Bool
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
				status := tc.status
				if upgraded.Load() {
					status = 200
				}
				w.WriteHeader(status)
				if tc.name == "account not found" {
					fmt.Fprint(w, `{"error":"account_not_found"}`)
					return
				}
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
			if got := b.SaveScheduling(ctx, tc.flag); got != "local" || calls.Load() != 0 || events != 1 {
				t.Fatal("local receipt", got, "calls", calls.Load(), "events", events)
			}
			f.check("EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE id=1 AND state='pending')")
			verifyMofaFixture(t, c)
			if calls.Load() != 1 || events != 1 {
				t.Fatal("calls", calls.Load(), "events", events)
			}
			queue, err := f.mofaQueue()
			if err != nil || tc.want == "" && len(queue) != 0 ||
				tc.want != "" && (len(queue) != 1 || queue[0].State != tc.want || queue[0].ID != 1) {
				t.Fatal("verification state", queue, err)
			}
			verifyMofaFixture(t, c)
			if calls.Load() != 1 {
				t.Fatal("reconfirmed or retried without delay", calls.Load())
			}
			if tc.name == "old server" {
				upgraded.Store(true)
				f.exec("UPDATE desk_mofa_scheduling SET retry_at=0 WHERE id=1")
				verifyMofaFixture(t, c)
				if calls.Load() != 2 {
					t.Fatal("scheduled probe did not reach upgraded server", calls.Load())
				}
				f.check("NOT EXISTS(SELECT 1 FROM desk_mofa_scheduling)")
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
		{"queue disk error", "CREATE TRIGGER reject_queue BEFORE INSERT ON desk_mofa_scheduling BEGIN SELECT RAISE(ABORT,'fixture'); END"},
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
			f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable IS NULL)
				AND NOT EXISTS(SELECT 1 FROM desk_mofa_scheduling)`)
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
	c.status.State = "paused"
	c.epoch++
	if got := b.SaveScheduling(ctx, mofaFlag(true)); got != "local" {
		t.Fatalf("pending record: %s", got)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable=1 AND prefix='new-local-value')
		AND (SELECT count(*) FROM desk_pending)=1
		AND EXISTS(SELECT 1 FROM desk_pending WHERE id='1' AND json_extract(next,'$.schedulable')=0
			AND json_extract(next,'$.prefix')='new-local-value')`)
	c.status.State = "online"
	// The normal record upload still owns the newer local version, so the
	// verification path cannot reach HTTP yet (the fixture has no transport).
	verifyMofaFixture(t, c)
	f.check("EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE id=1 AND state='pending' AND attempts=0)")
}

func storeMofaRemoteRecord(f *recoveryFixture) {
	f.t.Helper()
	f.exec(`INSERT OR REPLACE INTO desk_remote SELECT kind,id,uid,data FROM desktop_head WHERE kind='record' AND id='1'`)
}

func verifyMofaFixture(t *testing.T, c *Client) {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.verifyMofa(); err != nil {
		t.Fatal(err)
	}
}

func TestMofaSchedulingProjectionSurvivesPullAndReopen(t *testing.T) {
	c, f, cred := loginFixture(t)
	ctx := context.Background()
	storeMofaRemoteRecord(f)
	b := c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
	if got := b.SaveScheduling(ctx, mofaFlag(true)); got != "local" {
		t.Fatal(got)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable=1)
		AND EXISTS(SELECT 1 FROM desktop_head WHERE kind='record' AND id='1' AND json_extract(data,'$.schedulable') IS NULL)
		AND NOT EXISTS(SELECT 1 FROM desk_pending)`)

	path := f.st.Path()
	if err := f.st.Close(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(path, f.key, store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	f.st, f.db = st, st.DB()
	if err = f.init(); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable=1)
		AND EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE id=1 AND state='pending')`)
	pull := func(update string) {
		t.Helper()
		var uid, data string
		err := f.db.QueryRow("SELECT uid, "+update+" FROM desk_remote WHERE kind='record' AND id='1'").Scan(&uid, &data)
		if err != nil {
			t.Fatal(err)
		}
		next := f.cursor
		next.Seq++
		next.Token = newID()
		page := store.DesktopPage{Cursor: next, Changes: []store.DesktopChange{{Seq: next.Seq, Token: next.Token,
			Kind: "record", ID: "1", UID: uid, Data: json.RawMessage(data)}}}
		if err = f.applyPage(ctx, page); err != nil {
			t.Fatal(err)
		}
	}
	pull(`json_set(data,'$.prefix','site-edit','$.version',2)`)
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND prefix='site-edit' AND version=2 AND schedulable=1)
		AND EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE id=1 AND state='pending')`)
	pull(`json_set(data,'$.schedulable',0,'$.version',3)`)
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND prefix='site-edit' AND version=3 AND schedulable=0)
		AND EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE id=1 AND state='conflict')`)
}

func TestMofaSchedulingSupersedingObservationSurvivesSlowResponse(t *testing.T) {
	c, f, cred := loginFixture(t)
	ctx := context.Background()
	storeMofaRemoteRecord(f)
	entered := make(chan struct{})
	unblock := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct{ UID string }
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		close(entered)
		<-unblock
		json.NewEncoder(w).Encode(map[string]any{"id": 1, "uid": request.UID,
			"schedulable_known": true, "schedulable": true})
	}))
	defer server.Close()
	var released atomic.Bool
	release := func() {
		if released.CompareAndSwap(false, true) {
			close(unblock)
		}
	}
	defer release()
	c.http, c.site = server.Client(), server.URL
	b := c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
	if got := b.SaveScheduling(ctx, mofaFlag(true)); got != "local" {
		t.Fatal(got)
	}
	done := make(chan error, 1)
	go func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		done <- c.verifyMofa()
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("verification did not reach Key")
	}
	b = c.MofaBinding(ctx, "linked", c.site, cred.Email, cred.RecordID)
	if got := b.SaveScheduling(ctx, mofaFlag(false)); got != "local" {
		t.Fatal(got)
	}
	release()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND schedulable=0)
		AND EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE id=1 AND state='pending' AND observed=0)`)
}
