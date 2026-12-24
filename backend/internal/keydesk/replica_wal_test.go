package keydesk

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

func TestVaultWALPersistsEncryptedRecordAndOutbox(t *testing.T) {
	c, f, _ := loginFixture(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "keypouch.db")
	ctx := c.ctx
	var mode string
	if err := f.db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "delete" {
		t.Fatal("fixture must start in rollback-journal mode", mode, err)
	}
	if _, err := f.st.BackupTo(ctx, path); err != nil {
		t.Fatal(err)
	}
	open := func(t *testing.T) *vault {
		t.Helper()
		keys := &keypouch.DesktopKeys{Dir: dir, DBPath: path, Key: bytes.Clone(f.key)}
		v, err := openVault(keys, f.device, c.change)
		if err != nil {
			t.Fatal(err)
		}
		v.user = f.user
		v.api = api.New(v.st, v.user, c.change)
		return v
	}
	v := open(t)
	t.Cleanup(func() {
		if v != nil {
			v.close()
		}
	})
	c.v = v
	if err := v.db.QueryRow("PRAGMA journal_mode").Scan(&mode); err != nil || mode != "wal" {
		t.Fatal("existing desktop database did not switch to WAL", mode, err)
	}
	var synchronous int
	if err := v.db.QueryRow("PRAGMA synchronous").Scan(&synchronous); err != nil || synchronous != 2 {
		t.Fatal("WAL connection did not use synchronous=FULL", synchronous, err)
	}
	mainBefore, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	const password = "synthetic-wal-password-30253"
	input := store.RecordInput{GroupID: 12, Username: "wal@example.invalid", Password: password}
	reply := c.Request(http.MethodPost, "/api/records", encode(input))
	var rec store.Record
	if reply.Status != http.StatusCreated || json.Unmarshal([]byte(reply.Body), &rec) != nil || rec.ID <= 0 {
		t.Fatalf("local create failed, HTTP %d", reply.Status)
	}
	mainAfter, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(mainAfter, mainBefore) {
		t.Fatal("record unexpectedly reached the main file before the WAL checkpoint", err)
	}
	wal, err := os.ReadFile(path + "-wal")
	if err != nil || len(wal) <= 32 || bytes.Contains(wal, []byte(password)) {
		t.Fatal("the WAL was missing committed frames or contained plaintext", err)
	}
	assertSaved := func(db *sql.DB) {
		t.Helper()
		var saved bool
		err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM record r JOIN desk_pending p
			ON p.kind='record' AND p.id=CAST(r.id AS TEXT)
			WHERE r.id=? AND r.version=1 AND r.password=? AND json_extract(p.next,'$.password')=?)`,
			rec.ID, password, password).Scan(&saved)
		if err != nil || !saved {
			t.Fatal("record and queued write were not both present", err)
		}
	}
	backupPath := filepath.Join(dir, "snapshot.db")
	if _, err = v.st.BackupTo(ctx, backupPath); err != nil {
		t.Fatal(err)
	}
	backup, err := store.Open(backupPath, f.key, store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer backup.Close()
	assertSaved(backup.DB())

	v.close()
	v = nil
	reopened := open(t)
	defer reopened.close()
	assertSaved(reopened.db)
}
