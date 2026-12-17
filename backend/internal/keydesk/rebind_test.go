package keydesk

import (
	"context"
	"errors"
	"net"
	"net/url"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
)

const rebindTarget = "linked@example.invalid"

func TestRebindRejectsEarlierRevisionAfterEmailReturns(t *testing.T) {
	c, f, before := loginFixture(t)
	ready, err := c.CheckBoundRebind(c.ctx, c.site, 1, "linked", before.Email, rebindTarget, "", 0)
	if err != nil || ready == nil || ready.Version <= 0 {
		t.Fatalf("missing local version: %v", err)
	}
	f.exec("UPDATE record SET username='changed@example.invalid',version=version+1 WHERE id=1")
	f.exec("UPDATE record SET username=?,version=version+1 WHERE id=1", before.Email)
	if receipt, err := c.SaveBoundRebindAt(c.ctx, c.site, 1, "linked", before.Email, rebindTarget, ready.UID, ready.Version); receipt != nil || !errors.Is(err, store.ErrConflict) {
		t.Fatalf("stale version was accepted: %v", err)
	}
	f.check(`NOT EXISTS(SELECT 1 FROM history WHERE record_id=1) AND NOT EXISTS(SELECT 1 FROM desk_pending)`)
}

func TestRebindBoundImmediateAndIdempotent(t *testing.T) {
	c, f, before := loginFixture(t)
	f.exec("UPDATE record SET login_status='success', logged_in=1, schedulable=1, password='manual-fixture' WHERE id=1")
	f.exec("UPDATE record SET login_status='success' WHERE id=1")
	f.exec("UPDATE record SET username=? WHERE id=2", rebindTarget)
	c.status.State = "paused"
	for i := 0; i < 2; i++ {
		r, err := c.SaveBoundRebind(c.ctx, c.site, 1, "linked", before.Email, rebindTarget)
		if err != nil || r == nil || r.State(c.ctx) != RebindPending {
			t.Fatal("paused rename failed or incorrectly confirmed", err)
		}
		f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND username='linked@example.invalid' AND password='manual-fixture'
    AND totp_secret='JBSWY3DPEHPK3PXP' AND prefix='retain' AND refunded=1 AND logged_in=1 AND login_status='unverified' AND schedulable IS NULL)
    AND EXISTS(SELECT 1 FROM record WHERE id=2 AND username='linked@example.invalid' AND password='unchanged')
    AND (SELECT count(*) FROM desk_pending WHERE kind='record' AND allow_dup=1)=1
    AND (SELECT count(*) FROM history WHERE record_id=1)=1`)
	}
}

func TestRebindRejectsStaleBindingAndAtomicFailure(t *testing.T) {
	for _, tc := range []struct{ name, setup string }{
		{"different profile", "UPDATE desk_links SET profile='other'"},
		{"duplicate profile", "INSERT INTO desk_links VALUES(2,'other','linked')"},
		{"wrong id", "UPDATE desk_links SET id=2"},
		{"reused ID", "UPDATE desk_links SET uid='other'"},
		{"deleted", "UPDATE record SET deleted_at='2026-01-01' WHERE id=1"},
		{"different email", "UPDATE record SET username='other@example.invalid' WHERE id=1"},
		{"recovery", "INSERT INTO desk_kv VALUES('recovery','needed')"},
		{"unresolved conflict", `INSERT INTO desk_pending(op,kind,id,uid) VALUES('pending','record','1','uid');INSERT INTO desk_conflict(op) VALUES('pending')`},
		{"queue lost", "DROP TRIGGER desk_queue_UPDATE"},
		{"queue failure", "CREATE TRIGGER reject_rebind BEFORE INSERT ON desk_pending BEGIN SELECT RAISE(ABORT,'fixture'); END"},
		{"history failure", "CREATE TRIGGER reject_rebind BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'fixture'); END"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, before := loginFixture(t)
			f.exec(tc.setup)
			f.exec("CREATE TEMP TABLE baseline AS SELECT username,version,(SELECT count(*) FROM desk_pending) AS queued FROM record WHERE id=1")
			r, err := c.SaveBoundRebind(c.ctx, c.site, 1, "linked", before.Email, rebindTarget)
			if err == nil || r != nil {
				t.Fatal("unexpected fallback or accepted rename")
			}
			f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND username=(SELECT username FROM baseline) AND version=(SELECT version FROM baseline))
   AND NOT EXISTS(SELECT 1 FROM history WHERE record_id=1)
   AND (SELECT count(*) FROM desk_pending)=(SELECT queued FROM baseline)
   AND (SELECT op FROM desktop_context)=''`)
		})
	}
}

func TestRebindReceiptRequiresCurrentRecord(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state string
		dial  bool
		setup string
		want  RebindState
	}{
		{"dial offline", "offline", true, "", RebindOffline},
		{"503 or lost reply", "offline", false, "", RebindPending},
		{"missing queue", "offline", true, "DELETE FROM desk_pending", RebindPending},
		{"missing readback", "online", false, "DELETE FROM desk_pending", RebindPending},
		{"changed locally", "online", false, "UPDATE record SET username='manual@example.invalid' WHERE id=1", RebindConflict},
		{"changed binding", "online", false, "UPDATE desk_links SET uid='other'", RebindConflict},
		{"409", "offline", true, "INSERT INTO desk_conflict(op) SELECT op FROM desk_pending WHERE kind='record'", RebindConflict},
		{"confirmed", "online", false, "DELETE FROM desk_pending; UPDATE desk_remote SET data=(SELECT data FROM desktop_head WHERE kind='record' AND id='1') WHERE kind='record' AND id='1'", RebindConfirmed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, before := loginFixture(t)
			receipt, err := c.SaveBoundRebind(context.Background(), c.site, 1, "linked", before.Email, rebindTarget)
			if err != nil || receipt == nil {
				t.Fatal(err)
			}
			if tc.setup != "" {
				f.exec(tc.setup)
			}
			c.status.State, c.dialOffline = tc.state, tc.dial
			close(c.loginSync)
			if got := receipt.State(c.ctx); got != tc.want {
				t.Fatalf("receipt = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestRebindDialFailureDistinguishedFromLostReply(t *testing.T) {
	for _, op := range []string{"dial", "read", "write"} {
		err := desktopConnectionError(&url.Error{Op: "POST", Err: &net.OpError{Op: op, Err: errors.New("synthetic connection error")}})
		if !errors.Is(err, errOffline) || errors.Is(err, errDialOffline) != (op == "dial") {
			t.Fatalf("connection error classified incorrectly: %s", op)
		}
	}
}
