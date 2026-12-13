package keypouch

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

const desktopTestSite = "https://desktop.example.test"

func testDesktopKeys(t *testing.T, dir string, user int64, password string) *DesktopKeys {
	t.Helper()
	keys, err := OpenDesktopKeys(dir, "install", desktopTestSite, user, password)
	if err != nil {
		t.Fatal(err)
	}
	if keys.UserID <= 0 || (user != 0 && keys.UserID != user) || len(keys.Key) != 32 || keys.PasswordSet != (password != "") || filepath.Dir(keys.DBPath) != keys.Dir {
		t.Fatal("invalid desktop key handle")
	}
	return keys
}

func TestDesktopKeysAutoUnlockAndIdentityIsolation(t *testing.T) {
	dir := t.TempDir()
	if _, err := DesktopLastUser(dir, "install", desktopTestSite); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected last user on first start: %v", err)
	}
	if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 0, ""); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected offline first start: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("unauthenticated startup wrote a local profile")
	}
	a := testDesktopKeys(t, dir, 1, "")
	if encoded, err := json.Marshal(a); err != nil || string(encoded) != "{}" {
		t.Fatal("backend-only handle can be exposed in JSON")
	}
	copyA := bytes.Clone(a.Key)
	shared := a.Key
	a.Clear()
	if !bytes.Equal(shared, make([]byte, 32)) || a.Key != nil {
		t.Fatal("clearing the handle retained the database key")
	}
	reopened, err := OpenDesktopKeys(dir, "install", desktopTestSite+"/", 0, "")
	if err != nil || reopened.UserID != 1 || !bytes.Equal(copyA, reopened.Key) || reopened.DBPath != a.DBPath {
		t.Fatal("failed to reopen the same account offline")
	}
	b := testDesktopKeys(t, dir, 2, "")
	for _, tc := range []struct{ install, origin string }{
		{"install", "https://other.example.test"}, {"other", desktopTestSite},
	} {
		other, err := OpenDesktopKeys(dir, tc.install, tc.origin, 1, "")
		if err != nil || other.Dir == a.Dir || bytes.Equal(other.Key, copyA) {
			t.Fatal("site or installation reused another account")
		}
	}
	if b.Dir == a.Dir || bytes.Equal(copyA, b.Key) {
		t.Fatal("another account inherited the same storage")
	}
	if id, err := DesktopLastUser(dir, "install", desktopTestSite); err != nil || id != 2 {
		t.Fatal("last user not scoped to site and installation")
	}
	if got := testDesktopKeys(t, dir, 0, ""); got.UserID != 2 || !bytes.Equal(b.Key, got.Key) {
		t.Fatal("failed to resume most recent successful login")
	}
	if got := testDesktopKeys(t, dir, 1, ""); !bytes.Equal(got.Key, copyA) || got.DBPath != a.DBPath {
		t.Fatal("account switching lost existing local key")
	}
}

func TestDesktopKeysPasswordAndRevocation(t *testing.T) {
	dir := t.TempDir()
	const password, next = " synthetic local phrase ", "other synthetic phrase"
	a := testDesktopKeys(t, dir, 3, "")
	initial := bytes.Clone(a.Key)
	stale := testDesktopKeys(t, dir, 0, "")
	if err := a.SetPassword("", password); err != nil || !a.PasswordSet {
		t.Fatal("cannot enable password", err)
	}
	if err := stale.SetPassword("", ""); !errors.Is(err, ErrDesktopPassword) {
		t.Fatal("stale handle bypassed password change")
	}
	b, err := readCredentialFile(a.path)
	if err != nil || bytes.Contains(b, []byte(password)) || bytes.Contains(b, initial) {
		t.Fatal("password or raw database key exposed")
	}
	env, err := a.envelope()
	if err != nil || len(env.Salt) != 16 || bytes.Contains(env.Data, initial) {
		t.Fatal("password does not independently protect key inside the OS envelope")
	}
	if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 0, ""); !errors.Is(err, ErrDesktopPassword) {
		t.Fatal("password-protected account automatically unlocked")
	}
	if err := a.SetPassword("wrong", next); !errors.Is(err, ErrDesktopPassword) {
		t.Fatal("wrong current password accepted")
	}
	if err := a.SetPassword(password, next); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 0, password); !errors.Is(err, ErrDesktopPassword) {
		t.Fatal("old password still works")
	}
	if fresh := testDesktopKeys(t, dir, 0, next); !bytes.Equal(initial, fresh.Key) {
		t.Fatal("rotating password replaced the database key")
	}
	if err := a.Block(); err != nil {
		t.Fatal(err)
	}
	if err := a.SetPassword(next, ""); !errors.Is(err, ErrDesktopBlocked) {
		t.Fatal("password change bypassed revocation")
	}
	a.Clear()
	expectBlocked := func() {
		t.Helper()
		if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 0, next); !errors.Is(err, ErrDesktopBlocked) {
			t.Fatal("revocation not persisted across restart")
		}
	}
	expectBlocked()
	if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 3, ""); !errors.Is(err, ErrDesktopPassword) {
		t.Fatal("online reauthentication bypassed password protection")
	}
	expectBlocked()
	other := testDesktopKeys(t, dir, 4, "")
	if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 3, "wrong"); !errors.Is(err, ErrDesktopPassword) {
		t.Fatal("wrong password replaced key during reauthentication")
	}
	if got := testDesktopKeys(t, dir, 0, ""); !bytes.Equal(got.Key, other.Key) {
		t.Fatal("failed login changed last account")
	}
	verified := testDesktopKeys(t, dir, 3, next)
	if !bytes.Equal(verified.Key, initial) {
		t.Fatal("reauthentication lost pending data key")
	}
	if err := verified.SetPassword(next, ""); err != nil || verified.PasswordSet {
		t.Fatal("failed to return to automatic unlock", err)
	}
	if got := testDesktopKeys(t, dir, 0, ""); !bytes.Equal(got.Key, initial) {
		t.Fatal("automatic unlock did not resume")
	}
	if err := verified.Block(); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenDesktopKeys(dir, "install", desktopTestSite, 0, ""); !errors.Is(err, ErrDesktopBlocked) {
		t.Fatal("revocation ignored for automatic unlock")
	}
}

func TestDesktopKeysRefuseReplacementOrTampering(t *testing.T) {
	for _, tc := range []string{"database", "wal", "missing-account", "missing-site", "truncated", "substitution", "symlink-db", "symlink-key", "perms", "perms-site"} {
		if runtime.GOOS == "windows" && (tc == "symlink-db" || tc == "symlink-key" || tc == "perms" || tc == "perms-site") {
			continue
		}
		t.Run(tc, func(t *testing.T) {
			dir := t.TempDir()
			a := testDesktopKeys(t, dir, 5, "")
			b := testDesktopKeys(t, dir, 6, "")
			db := a.DBPath
			if tc == "wal" {
				db += "-wal"
			}
			pending := []byte("isolated pending data")
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			if tc != "missing-account" {
				must(os.WriteFile(db, pending, 0600))
			}
			switch tc {
			case "database", "wal", "missing-account":
				if tc == "missing-account" {
					testDesktopKeys(t, dir, 5, "")
				}
				must(os.Remove(a.path))
			case "missing-site":
				must(os.Remove(filepath.Join(filepath.Dir(a.path), "key")))
			case "truncated":
				must(os.WriteFile(a.path, []byte("truncated"), 0600))
			case "substitution":
				blob, err := os.ReadFile(b.path)
				must(err)
				must(os.WriteFile(a.path, blob, 0600))
			case "symlink-db":
				must(os.Rename(db, db+".other"))
				must(os.Symlink(db+".other", db))
			case "symlink-key":
				must(os.Rename(a.path, a.path+".other"))
				must(os.Symlink(a.path+".other", a.path))
			case "perms":
				must(os.Chmod(a.path, 0644))
			case "perms-site":
				must(os.Chmod(filepath.Dir(a.path), 0755))
			}
			before, readErr := os.ReadFile(a.path)
			if key, err := OpenDesktopKeys(dir, "install", desktopTestSite, 5, ""); err == nil || key != nil {
				t.Fatal("accepted compromised account")
			}
			after, err := os.ReadFile(a.path)
			if !bytes.Equal(after, before) || errors.Is(err, os.ErrNotExist) != errors.Is(readErr, os.ErrNotExist) {
				t.Fatal("key changed during failed open")
			}
			if tc != "missing-account" {
				content, err := os.ReadFile(db)
				if err != nil || !bytes.Equal(content, pending) {
					t.Fatal("pending data lost")
				}
			}
		})
	}
}

func TestDesktopKeysConcurrentFirstLogin(t *testing.T) {
	dir := t.TempDir()
	var wg sync.WaitGroup
	got := make(chan []byte, 8)
	for range cap(got) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			k, err := OpenDesktopKeys(dir, "install", desktopTestSite, 1, "")
			if err != nil {
				t.Error(err)
				return
			}
			got <- k.Key
		}()
	}
	wg.Wait()
	close(got)
	first := testDesktopKeys(t, dir, 0, "")
	if len(got) != cap(got) {
		t.Fatal("incomplete result set")
	}
	for key := range got {
		if !bytes.Equal(key, first.Key) {
			t.Fatal("competing login generated conflicting database keys")
		}
	}
}
