package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"slices"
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

func TestVaultIntelligenceUpgrade(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "vault.db")
	key := make([]byte, 32)
	rand.Read(key)
	old, err := Open(path, key, Options{Migrations: migrations[:47]})
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a synced, renamed field and a local edit interrupted before
	// the replica cleared its operation ID. Migration must not queue a write.
	_, err = old.DB().Exec(`
UPDATE meta SET value=json_set(value, '$.version', 1, '$.field_roles.intelligence',
    (SELECT id FROM field_def WHERE name='智商情况')) WHERE key='business_config';
UPDATE field_def SET name='自定义名称', options='["不降智","降智","待测"]' WHERE name='智商情况';
UPDATE desktop_context SET op=lower(hex(randomblob(16))), actor=7, device='test';
`)
	if closeErr := old.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}

	s, err := Open(path, key, Options{BackupDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	backups, err := filepath.Glob(filepath.Join(dir, "keymemo-premigrate-v47-*.db"))
	if err != nil || len(backups) != 1 {
		t.Fatal("missing pre-upgrade backup", err)
	}
	var queued bool
	if err := s.DB().QueryRow("SELECT EXISTS(SELECT 1 FROM desktop_journal WHERE length(op)=32)").Scan(&queued); err != nil || queued {
		t.Fatal("migration tagged as a local edit", err)
	}
	for _, f := range s.ListFields(false) {
		if f.Role == "intelligence" {
			if f.Name != "自定义名称" || !slices.Equal(f.Options, []string{"不降智", "降智", "待测", "未知"}) {
				t.Fatalf("unexpected migrated field: %+v", f)
			}
			return
		}
	}
	t.Fatal("missing intelligence role")
}
