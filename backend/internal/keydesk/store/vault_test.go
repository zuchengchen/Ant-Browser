package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"testing"
)

func TestEncryptedVault(t *testing.T) {
	p := filepath.Join(t.TempDir(), "vault.db")
	k := make([]byte, 32)
	rand.Read(k)
	s, e := Open(p, k, Options{})
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	if _, e = s.CreateGroup(context.Background(), "TEST-NO-PLAINTEXT"); e != nil {
		t.Fatal(e)
	}
	if _, e = s.BackupTo(context.Background(), p+".backup"); e != nil {
		t.Fatal(e)
	}
	for _, path := range []string{p, p + ".backup"} {
		b, e := os.ReadFile(path)
		if e != nil || len(b) < 4096 || bytes.Contains(b, []byte("TEST-NO-PLAINTEXT")) {
			t.Fatal("bad snapshot", e)
		}
		if db, err := rawOpen(path, make([]byte, 32)); err == nil {
			db.Close()
			t.Fatal("wrong key accepted")
		}
		db, e := rawOpen(path, k)
		if e != nil {
			t.Fatal(e)
		}
		var count int
		if e = db.QueryRow("SELECT count(*) FROM grp WHERE name='TEST-NO-PLAINTEXT'").Scan(&count); e != nil || count != 1 {
			t.Fatal("snapshot contents", e)
		}
		db.Close()
	}
}
