package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"github.com/ncruces/go-sqlite3"
	"github.com/ncruces/go-sqlite3/driver"
	_ "github.com/ncruces/go-sqlite3/embed"
	_ "github.com/ncruces/go-sqlite3/vfs/adiantum"
)

func vaultURI(path string, key []byte) string {
	p := filepath.ToSlash(path)
	if filepath.VolumeName(path) != "" {
		p = "/" + p
	}
	return (&url.URL{Scheme: "file", Path: p, RawQuery: "vfs=adiantum&hexkey=" + hex.EncodeToString(key) + "&_txlock=immediate"}).String()
}

// Keep SQLite keys inside the JS safe range. They are not identities: the
// independent immutable UID must match on both replicas before an update.
var lastID atomic.Int64

func nextID() int64 {
	var b [8]byte
	rand.Read(b[:])
	for {
		old := lastID.Load()
		n := max(old, (time.Now().UnixMilli()-1704067200000)<<14) + 1 + int64(binary.LittleEndian.Uint64(b[:])%16383)
		if lastID.CompareAndSwap(old, n) {
			return n
		}
	}
}

func rawOpen(path string, key []byte) (*sql.DB, error) {
	if len(key) != 32 {
		return nil, errors.New("本地密钥无效")
	}
	db, err := driver.Open(vaultURI(path, key), func(c *sqlite3.Conn) error {
		if err := c.Exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;"); err != nil {
			return err
		}
		return c.CreateFunction("desk_id", 0, 0, func(ctx sqlite3.Context, _ ...sqlite3.Value) { ctx.ResultInt64(nextID()) })
	})
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(3)
	if _, err = db.Exec("SELECT count(*) FROM sqlite_schema"); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func (s *Store) BackupTo(ctx context.Context, path string) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return 0, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".snapshot-*")
	if err != nil {
		return 0, err
	}
	tmp.Close()
	defer os.Remove(tmp.Name())
	c, err := s.db.Conn(ctx)
	if err != nil {
		return 0, err
	}
	defer c.Close()
	if err = c.Raw(func(conn any) error { return conn.(driver.Conn).Raw().Backup("main", vaultURI(tmp.Name(), s.key)) }); err != nil {
		return 0, err
	}
	check, err := rawOpen(tmp.Name(), s.key)
	if err != nil {
		return 0, err
	}
	var r string
	err = check.QueryRow("PRAGMA quick_check").Scan(&r)
	check.Close()
	if err != nil || r != "ok" {
		return 0, errors.New("无法验证本机快照")
	}
	info, err := os.Stat(tmp.Name())
	if err != nil {
		return 0, err
	}
	if err = os.Link(tmp.Name(), path); err != nil {
		return 0, err
	}
	return info.Size(), nil
}
