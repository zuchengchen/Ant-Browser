// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
)

// DesktopCursor is the last durably applied position. Tokens are independent
// random row identities. After an out-of-band restore, reusing the same
// sequence on a different branch will not make an old cursor valid.
type DesktopCursor struct {
	Database   string `json:"database"`
	Generation string `json:"generation"`
	Seq        int64  `json:"seq"`
	Token      string `json:"token"`
}

// Deleted is a hard deletion. Soft deletes remain a complete business row.
type DesktopChange struct {
	Seq      int64           `json:"seq"`
	Token    string          `json:"token"`
	Kind     string          `json:"kind"`
	ID       string          `json:"id"`
	UID      string          `json:"uid"`
	Owner    int64           `json:"owner"`
	Revision int64           `json:"revision"`
	At       string          `json:"at"`
	Deleted  bool            `json:"deleted"`
	Data     json.RawMessage `json:"data"`
	Op       string          `json:"op"`
	Actor    int64           `json:"actor"`
	Device   string          `json:"device"`
}

type DesktopPage struct {
	Cursor  DesktopCursor   `json:"cursor"`
	More    bool            `json:"more"`
	Changes []DesktopChange `json:"changes"`
}

const DesktopPageBytes = 4 << 20

// ErrDesktopReset requires an explicit recovery decision. Never recover by
// silently retrying with an empty cursor, even when the old sequence exists.
var ErrDesktopReset = errors.New("desktop_reset")

func desktopCheckCursor(ctx context.Context, q queryer, after DesktopCursor) (DesktopCursor, error) {
	var c DesktopCursor
	if err := q.QueryRowContext(ctx, `SELECT database_id,generation FROM desktop_identity WHERE id=1`).Scan(&c.Database, &c.Generation); err != nil {
		return DesktopCursor{}, err
	}
	if after == (DesktopCursor{}) {
		return c, nil
	}
	if after.Database != c.Database || after.Generation != c.Generation || after.Seq < 0 {
		return DesktopCursor{}, ErrDesktopReset
	}
	if after.Seq > 0 {
		var token string
		err := q.QueryRowContext(ctx, `SELECT token FROM desktop_journal WHERE seq=?`, after.Seq).Scan(&token)
		if errors.Is(err, sql.ErrNoRows) {
			return DesktopCursor{}, ErrDesktopReset
		}
		if err != nil {
			return DesktopCursor{}, err
		}
		if token != after.Token {
			return DesktopCursor{}, ErrDesktopReset
		}
	} else if after.Token != "" {
		return DesktopCursor{}, ErrDesktopReset
	}
	return after, nil
}

// DesktopCursor returns the global journal tip for a local checkpoint.
func (s *Store) DesktopCursor(ctx context.Context) (DesktopCursor, error) {
	var c DesktopCursor
	err := s.db.QueryRowContext(ctx, `SELECT i.database_id,i.generation,coalesce(j.seq,0),coalesce(j.token,'')
	FROM desktop_identity i LEFT JOIN desktop_journal j ON j.seq=(SELECT max(seq) FROM desktop_journal)
	WHERE i.id=1`).Scan(&c.Database, &c.Generation, &c.Seq, &c.Token)
	return c, err
}

const desktopJournalColumns = "seq,token,kind,id,uid,owner,revision,at,deleted,data,op,actor,device,full"

type desktopEntry struct {
	DesktopChange
	full bool
}

func scanDesktopEntry(row interface{ Scan(...any) error }) (desktopEntry, error) {
	var e desktopEntry
	var data string
	err := row.Scan(&e.Seq, &e.Token, &e.Kind, &e.ID, &e.UID, &e.Owner, &e.Revision, &e.At, &e.Deleted, &data, &e.Op, &e.Actor, &e.Device, &e.full)
	if errors.Is(err, sql.ErrNoRows) {
		return desktopEntry{}, ErrNotFound
	}
	if err != nil {
		return desktopEntry{}, err
	}
	if !json.Valid([]byte(data)) {
		return desktopEntry{}, fmt.Errorf("变更 %d 数据损坏", e.Seq)
	}
	e.Data = json.RawMessage(data)
	return e, nil
}

// complete reconstructs a full object from its nearest checkpoint and changed
// SQL columns. Unmarshalling into an existing map preserves all absent keys,
// whereas SQL NULL values explicitly replace their prior values.
func (e *desktopEntry) complete(ctx context.Context, q queryer, previous map[string]DesktopChange) error {
	if e.full {
		return nil
	}
	// Reuse a full row already reconstructed in this page. Never cross an
	// owner or revision gap, and keep the cache local to this read.
	var data map[string]json.RawMessage
	if base, ok := previous[e.UID]; ok && base.Owner == e.Owner && !base.Deleted && base.Revision+1 == e.Revision {
		if json.Unmarshal(base.Data, &data) != nil || data == nil {
			return fmt.Errorf("变更 %d 的历史版本损坏", e.Seq)
		}
		return e.patch(data)
	}
	rows, err := q.QueryContext(ctx, `SELECT revision, full, data FROM desktop_journal
		WHERE uid=? AND owner=? AND revision >= (
			SELECT max(revision) FROM desktop_journal WHERE uid=? AND owner=? AND revision<? AND full=1
		) AND revision<? ORDER BY revision`, e.UID, e.Owner, e.UID, e.Owner, e.Revision, e.Revision)
	if err != nil {
		return err
	}
	defer rows.Close()
	var prev int64
	for rows.Next() {
		var revision int64
		var full bool
		var body string
		if err = rows.Scan(&revision, &full, &body); err != nil {
			return err
		}
		if full != (prev == 0) || (prev > 0 && revision != prev+1) || json.Unmarshal([]byte(body), &data) != nil || data == nil {
			return fmt.Errorf("变更 %d 的历史版本损坏", e.Seq)
		}
		prev = revision
	}
	if err = rows.Err(); err != nil {
		return err
	}
	if prev == 0 || prev+1 != e.Revision {
		return fmt.Errorf("变更 %d 的历史版本不完整", e.Seq)
	}
	return e.patch(data)
}

func (e *desktopEntry) patch(data map[string]json.RawMessage) error {
	if json.Unmarshal(e.Data, &data) != nil || data == nil {
		return fmt.Errorf("变更 %d 的历史版本不完整", e.Seq)
	}
	var err error
	e.Data, err = json.Marshal(data)
	return err
}

// DesktopVersion reconstructs exactly one visible version, never today's row.
func (s *Store) DesktopVersion(ctx context.Context, userID, seq int64) (DesktopChange, error) {
	return desktopVersion(ctx, s.db, userID, seq)
}

func desktopVersion(ctx context.Context, q queryer, userID, seq int64) (DesktopChange, error) {
	if userID <= 0 {
		return DesktopChange{}, ErrInvalid
	}
	e, err := scanDesktopEntry(q.QueryRowContext(ctx, `SELECT `+desktopJournalColumns+`
		FROM desktop_journal WHERE seq=? AND owner IN (0,?)`, seq, userID))
	if err != nil {
		return DesktopChange{}, err
	}
	if err = e.complete(ctx, q, nil); err != nil {
		return DesktopChange{}, err
	}
	return e.DesktopChange, nil
}

// DesktopChanges emits committed versions only. The journal is append-only.
// Complete the read before replaying patches so even a single-connection
// database can fetch a page. Read one extra row to determine More.
func (s *Store) DesktopChanges(ctx context.Context, userID int64, after DesktopCursor, limit int) (DesktopPage, error) {
	if userID <= 0 || limit < 0 {
		return DesktopPage{}, ErrInvalid
	}
	if limit == 0 || limit > 500 {
		limit = 500
	}
	cur, err := desktopCheckCursor(ctx, s.db, after)
	if err != nil {
		return DesktopPage{}, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+desktopJournalColumns+` FROM desktop_journal
		WHERE seq>? AND owner IN (0,?) ORDER BY seq LIMIT ?`, cur.Seq, userID, limit+1)
	if err != nil {
		return DesktopPage{}, err
	}
	defer rows.Close()
	page := DesktopPage{Cursor: cur, Changes: []DesktopChange{}}
	var entries []desktopEntry
	var size int
	for rows.Next() {
		if len(entries) == limit || size >= DesktopPageBytes {
			page.More = true
			break
		}
		e, err := scanDesktopEntry(rows)
		if err != nil {
			return DesktopPage{}, err
		}
		size += len(e.Data)
		entries = append(entries, e)
	}
	if err = rows.Err(); err != nil {
		return DesktopPage{}, err
	}
	if err = rows.Close(); err != nil {
		return DesktopPage{}, err
	}
	size = 0
	previous := make(map[string]DesktopChange, len(entries))
	for _, e := range entries {
		if err = e.complete(ctx, s.db, previous); err != nil {
			return DesktopPage{}, err
		}
		if size > 0 && size+len(e.Data) > DesktopPageBytes {
			page.More = true
			break
		}
		size += len(e.Data)
		previous[e.UID] = e.DesktopChange
		page.Changes = append(page.Changes, e.DesktopChange)
		page.Cursor.Seq = e.Seq
		page.Cursor.Token = e.Token
	}
	return page, nil
}

// MarkDesktopRestore rotates the generation on the staged, encrypted copy.
// Do not mutate the backup or make a potentially incomplete restore live.
// A pre-v46 database receives a new identity when first migrated.
func MarkDesktopRestore(path string, key []byte) error {
	db, err := rawOpen(path, key)
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var version int
	if err = db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return err
	}
	if version >= 46 {
		res, err := db.Exec(`UPDATE desktop_identity SET generation=lower(hex(randomblob(16))) WHERE id=1`)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return errors.New("恢复备份缺少同步身份")
		}
	}
	// The restore command renames a single file, so checkpoint first.
	var mode string
	if err = db.QueryRow(`PRAGMA journal_mode=DELETE`).Scan(&mode); err != nil {
		return err
	}
	if mode != "delete" {
		return errors.New("恢复备份未能合并 WAL")
	}
	return db.Close()
}
