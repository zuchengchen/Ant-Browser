package keydesk

import (
	"context"
	"strings"
	"testing"

	"ant-chrome/backend/internal/keypouch"
)

func loginFixture(t *testing.T) (*Client, *recoveryFixture, keypouch.LocalGPTCredential) {
	t.Helper()
	f := testRecovery(t)
	f.exec("DELETE FROM desk_kv WHERE key='recovery'")
	before := keypouch.LocalGPTCredential{Site: "https://site.example.invalid", RecordID: 1,
		Email: "owner@example.invalid", Password: "original-fixture", TOTPSecret: "JBSWY3DPEHPK3PXP"}
	f.exec("UPDATE record SET username=?,password=?,totp_secret=?,prefix='retain',refunded=1 WHERE id=1",
		before.Email, before.Password, before.TOTPSecret)
	f.exec("INSERT INTO desk_links SELECT 1,uid,'linked' FROM desktop_head WHERE kind='record' AND id='1'")
	c := &Client{ctx: context.Background(), v: f.vault, site: before.Site, status: Status{State: "offline"},
		emit: func(string, any) {}}
	return c, f, before
}

func TestBoundLoginOnlyEditsSubmittedFields(t *testing.T) {
	c, f, before := loginFixture(t)
	changes := 0
	c.emit = func(event string, value any) {
		if strings.Contains(encode(value), "fixture") || strings.Contains(encode(value), before.TOTPSecret) {
			t.Fatal("secret exposed in a desktop event")
		}
		if event == "key:change" {
			if encode(value) != `{"action":"ant_sync","id":1,"kind":"record"}` {
				t.Fatal("wrong account refresh event")
			}
			changes++
		}
	}
	receipt, err := c.SaveBoundLogin(c.ctx, "linked", before, "updated-fixture", "")
	if err != nil || receipt == nil || receipt.Confirmed(c.ctx) {
		t.Fatal("offline local save incorrectly acknowledged", err)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND password='updated-fixture'
		AND prefix='retain' AND refunded=1 AND totp_secret='JBSWY3DPEHPK3PXP')
		AND (SELECT count(*) FROM desk_pending WHERE kind='record')=1
		AND EXISTS(SELECT 1 FROM history WHERE record_id=1 AND json_extract(changes,'$[0].secret')=1)`)
	if _, err = c.SaveBoundLogin(c.ctx, "linked", before, "another-fixture", ""); err == nil {
		t.Fatal("stale cache overwrote a newer password")
	}
	if _, err = c.SaveBoundLogin(c.ctx, "linked", before, "", "MZXW6YTBOI"); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND password='updated-fixture' AND totp_secret='MZXW6YTBOI')
		AND (SELECT count(*) FROM desk_pending WHERE kind='record')=2`)
	if changes != 2 || c.status.Pending != 2 || !c.lastUse.IsZero() {
		t.Fatal("unexpected refresh count, queue, or session extension")
	}
}

func TestBoundLoginRequiresCurrentIdentityAndAtomicQueue(t *testing.T) {
	for _, tc := range []struct{ name, setup string }{
		{"different profile", "UPDATE desk_links SET profile='other'"},
		{"duplicate profile", "INSERT INTO desk_links VALUES(2,'other','linked')"},
		{"reused ID", "UPDATE desk_links SET uid='other'"},
		{"deleted", "UPDATE record SET deleted_at='2026-01-01' WHERE id=1"},
		{"different email", "UPDATE record SET username='other@example.invalid' WHERE id=1"},
		{"recovery", "INSERT INTO desk_kv VALUES('recovery','needed')"},
		{"unresolved conflict", `INSERT INTO desk_pending(op,kind,id,uid) VALUES('pending','record','1','uid');
			INSERT INTO desk_conflict(op) VALUES('pending')`},
		{"queue trigger missing", "DROP TRIGGER desk_queue_UPDATE"},
		{"queue failure", "CREATE TRIGGER reject_login BEFORE INSERT ON desk_pending BEGIN SELECT RAISE(ABORT,'fixture'); END"},
		{"history failure", "CREATE TRIGGER reject_login BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'fixture'); END"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, before := loginFixture(t)
			f.exec(tc.setup)
			f.exec("CREATE TEMP TABLE baseline AS SELECT version,(SELECT count(*) FROM desk_pending) AS queued FROM record WHERE id=1")
			if receipt, err := c.SaveBoundLogin(c.ctx, "linked", before, "changed-fixture", ""); err == nil || receipt != nil {
				t.Fatal("write must stop without paired fallback")
			}
			f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND password='original-fixture' AND version=(SELECT version FROM baseline))
				AND NOT EXISTS(SELECT 1 FROM history WHERE record_id=1)
				AND (SELECT count(*) FROM desk_pending)=(SELECT queued FROM baseline)
				AND (SELECT op FROM desktop_context)=''`)
		})
	}
}
