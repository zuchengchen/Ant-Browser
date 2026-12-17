package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"ant-chrome/backend/internal/keypouch"
)

func TestKeyPouchGPTLoginLinksAreRejectedLocally(t *testing.T) {
	isolateKeyPouchUser(t)
	t.Setenv("ANT_KEYPOUCH_URL", "")
	app := ugCompatApp(t)
	check := func() {
		t.Helper()
		for _, name := range []string{"login-gpt", "login-gpt-in-instance"} {
			action, ticket, ok := keypouch.ParseLink("ant-browser://keypouch/" + name + "/" + strings.Repeat("a", 32))
			if !ok {
				t.Fatalf("%s should still be recognized for a local explanation", name)
			}
			err := app.handleKeyPouchAction(context.Background(), action, ticket, func(int) bool {
				t.Error("legacy login link tried to focus a browser")
				return false
			})
			if err == nil || !strings.Contains(err.Error(), "Ant") || !strings.Contains(err.Error(), "本机账号") || strings.Contains(err.Error(), ticket) {
				t.Fatalf("%s did not direct the user to a local account: %v", name, err)
			}
		}
	}
	check()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("legacy login link contacted the paired site")
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(server.Close)
	t.Setenv("ANT_KEYPOUCH_URL", server.URL)
	if _, err := app.keyPouchDevice(server.URL, true); err != nil {
		t.Fatal(err)
	}
	check()
}

func TestKeyPouchGPTLoginStartsWhenProfileDidNotSelectTheExtension(t *testing.T) {
	isolateKeyPouchUser(t)
	app := ugCompatApp(t)
	profile, err := app.BrowserProfileCreate(BrowserProfileInput{
		ProfileName: "login-target@example.test", UserDataDir: t.TempDir(),
		ProxyId: "__direct__",
	})
	if err != nil {
		t.Fatal(err)
	}
	id := profile.ProfileId
	m := app.browserMgr
	if err := m.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ExtensionDAO.SetProfileSettings(id, nil, true); err != nil {
		t.Fatal(err)
	}
	if paths := m.ProfileExtensionLoadPaths(profile); len(paths) != 0 {
		t.Fatalf("profile load paths = %v, want none", paths)
	}
	ext := app.resolveAppPath(filepath.Join("data", keyPouchExtensionDirectory))
	probe := testRetainedGPTDebug(t, m.ResolveUserDataDir(profile), ext)
	profile.Running, profile.DebugReady, profile.DebugPort = true, true, probe.port
	if runtime.GOOS == "windows" {
		profile.Pid = 1
	}
	account := testLocalGPTCredential()
	if _, err := app.startKeyPouchGPTLogin(context.Background(), id, func() (localGPTCredential, error) {
		return account, nil
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case received := <-probe.requested:
		if received.email != account.Email || received.record != account.RecordID {
			t.Fatal("extension received a different login account")
		}
	default:
		t.Fatal("the configured instance did not receive the local request")
	}
}
