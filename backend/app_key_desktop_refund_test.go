package backend

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func refundProfile(t *testing.T, a *App, name string) *BrowserProfile {
	t.Helper()
	p, err := a.BrowserProfileCreate(BrowserProfileInput{ProfileName: name, UserDataDir: t.TempDir(), ProxyId: "__direct__"})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestKeyDesktopRefundTarget(t *testing.T) {
	a, store := desktopProfileFixture(t)
	check := func(want string) {
		t.Helper()
		got, err := a.readDesktopRefund(store, store.rec.ID)
		if want == "" && err == nil || want != "" && (err != nil || got.profileID != want) {
			t.Fatalf("target = %q, err = %v, want %q", got.profileID, err, want)
		}
	}
	other := refundProfile(t, a, store.rec.Email)
	check("")
	p := refundProfile(t, a, "refund@gmail.com")
	check(p.ProfileId)
	if err := a.SaveKeyPouchGPTLoginProfile(other.ProfileId); err != nil {
		t.Fatal(err)
	}
	check(other.ProfileId)
	if err := a.BrowserProfileDelete(other.ProfileId); err != nil {
		t.Fatal(err)
	}
	check("") // A deleted selection cannot silently redirect the account.
	if err := a.SaveKeyPouchGPTLoginProfile(""); err != nil {
		t.Fatal(err)
	}
	check(p.ProfileId)
	alias := refundProfile(t, a, "alias@example.test")
	alias.ProfileName = "REFUND@gmail.com"
	check("")
	alias.ProfileName, alias.UserDataDir = "alias@example.test", p.UserDataDir
	check("")
}

func TestKeyDesktopRefundRejectsInvalidRecord(t *testing.T) {
	a, store := desktopProfileFixture(t)
	refundProfile(t, a, "refund@gmail.com")
	original := store.rec
	for _, change := range []func(*desktopProfileRecord){
		func(r *desktopProfileRecord) { r.Deleted = true },
		func(r *desktopProfileRecord) { r.Conflict = true },
		func(r *desktopProfileRecord) { r.UID = "" },
		func(r *desktopProfileRecord) { r.Email = "username" },
		func(r *desktopProfileRecord) { r.Site = "https://other.example.test" },
	} {
		store.rec = original
		change(&store.rec)
		if _, err := a.readDesktopRefund(store, original.ID); err == nil {
			t.Fatal("accepted an invalid refund record")
		}
	}
}

func TestKeyDesktopRefundUsesSelectedRecordOnceWithoutPairing(t *testing.T) {
	a, store := desktopProfileFixture(t)
	p := refundProfile(t, a, "refund@gmail.com")
	bound := refundProfile(t, a, store.rec.Email)
	store.links[store.rec.ID] = bound.ProfileId
	saved := localGPTCredential{Site: store.rec.Site, RecordID: 42, Email: p.ProfileName, Password: "original"}
	if err := a.saveLocalGPTCredential(p.ProfileId, saved); err != nil {
		t.Fatal(err)
	}
	if err := a.browserMgr.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	probe := testRetainedGPTDebug(t, a.browserMgr.ResolveUserDataDir(p), a.resolveAppPath(filepath.Join("data", keyPouchExtensionDirectory)))
	p.Running, p.DebugReady, p.DebugPort = true, true, probe.port
	if runtime.GOOS == "windows" {
		p.Pid = 1
	}
	do := func(s desktopProfileStore) error {
		return a.openDesktopRefund(context.Background(), s, store.rec.ID)
	}
	if err := do(store); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-probe.requested:
		if got.record != store.rec.ID || got.email != store.rec.Email {
			t.Fatal("desktop login sent the wrong account")
		}
	default:
		t.Fatal("no one-time login in the refund instance")
	}
	if probe.activated.Load() != 0 {
		t.Fatal("background login activated a tab")
	}
	if err := a.showDesktopRefundProgress(context.Background(), store, store.rec.ID); err != nil || probe.activated.Load() != 1 {
		t.Fatal("explicit progress view did not activate the exact login tab", err)
	}
	for _, field := range []struct {
		change func(*desktopProfileRecord)
	}{
		{func(record *desktopProfileRecord) { record.UID = "replaced" }},
		{func(record *desktopProfileRecord) { record.Email = "replaced@example.test" }},
	} {
		stale := *store
		field.change(&stale.rec)
		if err := a.showDesktopRefundProgress(context.Background(), &stale, store.rec.ID); err == nil || probe.activated.Load() != 1 {
			t.Fatal("opened a stale account's background login")
		}
	}
	probe.replacedTarget.Store(true)
	if err := a.showDesktopRefundProgress(context.Background(), store, store.rec.ID); err == nil || probe.activated.Load() != 1 {
		t.Fatal("activated a repurposed login tab")
	}
	if err := do(&lockedRefundStore{testDesktopProfileStore: store}); !errors.Is(err, errDesktopProfileChanged) || len(probe.requested) != 0 {
		t.Fatal("delivered credentials after the vault locked", err)
	}
	if got, err := a.readLocalGPTCredential(p.ProfileId); err != nil || got == nil || *got != saved || probe.writes.Load() != 0 || probe.clears.Load() != 0 {
		t.Fatal("changed the target's credentials")
	}
	if store.binds != 0 || store.links[store.rec.ID] != bound.ProfileId || bound.Running || ugCompatCount(t, a, "SELECT count(*) FROM browser_profiles") != 2 {
		t.Fatal("changed the account's own instance or binding")
	}
	if _, err := a.keyPouchDevice(store.rec.Site, false); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created a device identity for a local refund")
	}
}

type lockedRefundStore struct {
	*testDesktopProfileStore
	read bool
}

func (s *lockedRefundStore) desktopProfile(id int64) (desktopProfileRecord, error) {
	if s.read {
		return desktopProfileRecord{}, errors.New("vault locked")
	}
	s.read = true
	return s.testDesktopProfileStore.desktopProfile(id)
}

func TestKeyDesktopRefundRechecksQueuedLaunch(t *testing.T) {
	for _, change := range []string{"account", "profile"} {
		t.Run(change, func(t *testing.T) {
			a, store := desktopProfileFixture(t)
			p := refundProfile(t, a, "refund@gmail.com")
			other := refundProfile(t, a, "other@example.test")
			a.setInstanceLaunchLimit(1)
			release, _ := a.acquireInstanceLaunchSlot("occupied")
			defer release()
			done := make(chan error, 1)
			go func() {
				done <- a.openDesktopRefund(context.Background(), store, store.rec.ID)
			}()
			gate := a.launchGate()
			deadline := time.Now().Add(5 * time.Second)
			for {
				gate.mu.Lock()
				waiting := gate.waiting
				gate.mu.Unlock()
				if waiting == 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("refund did not wait for an instance slot")
				}
				time.Sleep(5 * time.Millisecond)
			}
			if change == "account" {
				store.rec.UID = "replaced"
			} else if err := a.SaveKeyPouchGPTLoginProfile(other.ProfileId); err != nil {
				t.Fatal(err)
			}
			release()
			if err := <-done; !errors.Is(err, errDesktopProfileChanged) || p.Running || other.Running || gate.occupied() != 0 {
				t.Fatal("stale launch did not release its slot", err)
			}
		})
	}
}
