package keydesk

import (
	"encoding/json"
	"testing"

	"ant-chrome/backend/internal/keypouch"
)

func TestLegacyLoginReviewPreservesBothInputs(t *testing.T) {
	c, f, original := loginFixture(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	c.installation, c.wake = "legacy-review-fixture", make(chan struct{}, 1)
	f.keys = &keypouch.DesktopKeys{Key: f.key}
	cached := original
	cached.Password, cached.TOTPSecret, cached.LoginSecretsPending = "updated-fixture", "MZXW6YTBOI", true
	if err := keypouch.SaveLocalGPTCredential(c.installation, "linked", cached); err != nil {
		t.Fatal(err)
	}
	conflict := func() string {
		t.Helper()
		raw, err := c.Control("conflicts", "{}")
		var result struct{ Items []struct{ ID, Source string } }
		if err != nil || json.Unmarshal([]byte(raw), &result) != nil || len(result.Items) != 1 || result.Items[0].Source != "legacyLogin" {
			t.Fatal("expected one legacy login review", err)
		}
		return result.Items[0].ID
	}
	resolve := func(id string) error {
		t.Helper()
		_, err := c.Control("resolve", encode(params{ID: id, Choices: map[string]string{"password": "local", "totp_secret": "remote"}}))
		return err
	}
	id := conflict()
	f.check("NOT EXISTS(SELECT 1 FROM desk_pending) AND NOT EXISTS(SELECT 1 FROM desk_legacy_login)")
	select {
	case <-c.wake:
		t.Fatal("reading a conflict requested a website sync")
	default:
	}
	f.exec("UPDATE record SET version=version+1 WHERE id=1")
	if err := resolve(id); err != errLegacyLogin {
		t.Fatal("a stale review was accepted", err)
	}
	id = conflict()
	f.exec(`CREATE TRIGGER fail_legacy_queue BEFORE INSERT ON desk_pending BEGIN SELECT RAISE(ABORT,'fixture'); END`)
	if err := resolve(id); err == nil {
		t.Fatal("the review ignored the queue failure")
	}
	f.check("NOT EXISTS(SELECT 1 FROM desk_legacy_login) AND NOT EXISTS(SELECT 1 FROM desk_pending) AND (SELECT op FROM desktop_context)=''")
	got, err := keypouch.ReadLocalGPTCredential(c.installation, "linked")
	if err != nil || got == nil || *got != cached {
		t.Fatal("a failed review altered the retained cache", err)
	}
	f.exec("DROP TRIGGER fail_legacy_queue")
	if err := resolve(id); err != nil {
		t.Fatal(err)
	}
	select {
	case <-c.wake:
	default:
		t.Fatal("a committed credential update did not wake the sync worker")
	}
	f.check(`(SELECT count(*) FROM desk_pending WHERE kind='record' AND id='1')=1
		AND EXISTS(SELECT 1 FROM record WHERE id=1 AND password='updated-fixture' AND totp_secret='JBSWY3DPEHPK3PXP')
		AND EXISTS(SELECT 1 FROM history WHERE record_id=1 AND json_extract(changes,'$[0].secret')=1)`)
	var ref string
	if err := f.db.QueryRow("SELECT 'g:'||token FROM desk_legacy_login").Scan(&ref); err != nil {
		t.Fatal(err)
	}
	raw, err := c.Control("snapshot", encode(params{ID: ref}))
	var history snapshot
	if err != nil || json.Unmarshal([]byte(raw), &history) != nil {
		t.Fatal("review history unreadable", err)
	}
	if history.Before["password"] != original.Password || history.Cached["password"] != cached.Password ||
		history.Cached["totp_secret"] != cached.TOTPSecret || history.After["totp_secret"] != original.TOTPSecret {
		t.Fatal("review history lost an input or result")
	}
	got, err = keypouch.ReadLocalGPTCredential(c.installation, "linked")
	if err != nil || got == nil || got.LoginSecretsPending || got.Password != cached.Password || got.TOTPSecret != original.TOTPSecret {
		t.Fatal("instance cache did not adopt the selected values", err)
	}
	if err := resolve(id); err != errLegacyLogin {
		t.Fatal("duplicate decision was accepted", err)
	}
}
