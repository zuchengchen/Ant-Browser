package backend

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
)

func outlookSnapshotFixture() keypouch.LocalOutlookCredential {
	return keypouch.LocalOutlookCredential{
		Site: "https://keys.example.test", RecordID: 78, RecordEmail: "member@example.test",
		Email: "mailbox@example.test", Password: "  synthetic mailbox password  ",
	}
}

func TestLocalOutlookSnapshotCloneAndPermanentDeletion(t *testing.T) {
	newKeyPouchSettingsTestApp(t)
	app := ugCompatApp(t)
	credential := outlookSnapshotFixture()
	p, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: credential.RecordEmail})
	if err != nil {
		t.Fatal(err)
	}
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, p.ProfileId, credential); err != nil {
		t.Fatal(err)
	}
	if err := app.saveLocalGPTCredential(p.ProfileId, testLocalGPTCredential()); err != nil {
		t.Fatal(err)
	}
	for _, copyGPT := range []bool{false, true} {
		clone, err := app.BrowserProfileCopyWithOptions(p.ProfileId, "Clone", BrowserProfileCopyOptions{CopyGPTCredential: copyGPT})
		if err != nil {
			t.Fatal(err)
		}
		if got, err := keypouch.ReadLocalOutlookCredential(app.appRoot, clone.ProfileId); err != nil || got != nil {
			t.Fatal("a copied instance inherited the Outlook snapshot")
		}
	}
	if err := app.BrowserProfileDelete(p.ProfileId); err != nil {
		t.Fatal(err)
	}
	if _, err := app.BrowserProfileRestore(p.ProfileId); err != nil {
		t.Fatal(err)
	}
	if got, err := keypouch.ReadLocalOutlookCredential(app.appRoot, p.ProfileId); err != nil || got == nil || *got != credential {
		t.Fatal("restored instance lost its Outlook snapshot")
	}
	if err := app.BrowserProfileDelete(p.ProfileId); err != nil {
		t.Fatal(err)
	}
	if err := app.BrowserProfilePermanentlyDelete(p.ProfileId); err != nil {
		t.Fatal(err)
	}
	if got, err := keypouch.ReadLocalOutlookCredential(app.appRoot, p.ProfileId); err != nil || got != nil {
		t.Fatal("permanently deleted instance retained the Outlook snapshot")
	}
}

func TestLocalOutlookSnapshotRuntimePreparation(t *testing.T) {
	newKeyPouchSettingsTestApp(t)
	app := ugCompatApp(t)
	credential := outlookSnapshotFixture()
	p, err := app.BrowserProfileCreate(BrowserProfileInput{ProfileName: credential.RecordEmail})
	if err != nil {
		t.Fatal(err)
	}
	if err := app.browserMgr.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	dir := app.browserMgr.ResolveUserDataDir(p)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	builtin := app.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
	probe := testRetainedCredentialDebug(t, dir, builtin, browser.OutlookLoginExtensionID)
	probe.hasSession.Store(false)
	p.DebugPort = probe.port
	ctx := context.Background()
	prepare := func(paths []string, recovered bool) error {
		app.browserMgr.Mutex.Lock()
		defer app.browserMgr.Mutex.Unlock()
		_, err := app.prepareProfileExtensionsLocked(ctx, p, paths, recovered)
		return err
	}
	selected := []string{builtin}
	if err := prepare(selected, false); err != nil || probe.tabs.Load() != 0 {
		t.Fatal("a profile without a snapshot opened an Outlook handoff page")
	}
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, p.ProfileId, credential); err != nil {
		t.Fatal(err)
	}
	if err := prepare(nil, false); err != nil || probe.tabs.Load() != 0 {
		t.Fatal("an unselected extension received an Outlook handoff")
	}
	for _, recovered := range []bool{false, true} {
		if err := prepare(selected, recovered); err != nil {
			t.Fatal(err)
		}
	}
	if probe.writes.Load() != 2 || !probe.hasSession.Load() || probe.email.Load() != credential.Email {
		t.Fatal("normal launch or recovery failed to stage the matching Outlook snapshot")
	}
	for _, name := range []string{outlookSessionMarker, outlookSessionMarker + "-temp"} {
		if private, err := isLocalCredentialArchiveEntry(dir, filepath.Join(dir, name), nil); err != nil || !private {
			t.Fatal("Outlook session marker would enter an archive")
		}
	}
	p.ProfileName = "renamed@example.test"
	probe.wrongDir.Store(true)
	if err := prepare(selected, true); !errors.Is(err, errOutlookSessionRecovery) || !probe.hasSession.Load() || probe.clears.Load() != 0 {
		t.Fatal("an unverified runtime was cleared or produced the wrong recovery error")
	}
	if previous, err := outlookSessionExtension(dir); err != nil || previous != builtin {
		t.Fatal("a failed Outlook recovery lost its retry marker")
	}
	probe.wrongDir.Store(false)
	if err := prepare(selected, true); err != nil || probe.hasSession.Load() || probe.clears.Load() != 1 || probe.writes.Load() != 2 {
		t.Fatal("verified recovery staged a snapshot for the old record name")
	}
	p.ProfileName = credential.RecordEmail
	if err := prepare(selected, true); err != nil || !probe.hasSession.Load() {
		t.Fatal("matching snapshot did not stage again")
	}
	if err := prepare(nil, true); err != nil || probe.hasSession.Load() || probe.clears.Load() != 2 {
		t.Fatal("deselected Outlook extension kept its previous credential")
	}
	if previous, err := outlookSessionExtension(dir); err != nil || previous != "" {
		t.Fatal("verified clear retained the Outlook session marker")
	}
	if probe.tabs.Load() != probe.closed.Load() || probe.activated.Load() != 0 {
		t.Fatal("restaging kept or activated an auxiliary login page")
	}
}

func TestOutlookSharedProfileCannotAdoptRetainedSession(t *testing.T) {
	newKeyPouchSettingsTestApp(t)
	dir := t.TempDir()
	owner := &BrowserProfile{ProfileId: "owner", UserDataDir: dir}
	alias := &BrowserProfile{ProfileId: "alias", UserDataDir: dir}
	app, port := runtimeRestoreTestApp(t, owner, alias)
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, owner.ProfileId, outlookSnapshotFixture()); err != nil {
		t.Fatal(err)
	}
	if _, err := app.BrowserInstanceStart(alias.ProfileId); !errors.Is(err, errOutlookSharedRuntime) {
		t.Fatalf("a shared start was not classified as an Outlook ownership failure: %v", err)
	}
	if err := keypouch.RemoveLocalOutlookCredential(app.appRoot, owner.ProfileId); err != nil {
		t.Fatal(err)
	}
	builtin := app.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
	if err := rememberOutlookSessionExtension(dir, builtin); err != nil {
		t.Fatal(err)
	}
	app.browserMgr.Mutex.Lock()
	defer app.browserMgr.Mutex.Unlock()
	detection := browserRuntimeDetection{PID: 101, DebugPort: port, DebugReady: true}
	if err := app.adoptDetectedBrowserLocked(context.Background(), alias, detection); !errors.Is(err, errOutlookSharedRuntime) || alias.Running {
		t.Fatalf("an alias adopted a marked Outlook browser: %v", err)
	}
}
