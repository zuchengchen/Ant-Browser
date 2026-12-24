// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
)

// DraftForm preserves unfinished input, including unknown fields and invalid dates or seeds.
// Formal-record validation is deliberately deferred until the user saves the record.
type DraftForm struct {
	GroupID           int64             `json:"group_id"`
	Deleted           *bool             `json:"deleted,omitempty"`
	Prefix            *string           `json:"prefix,omitempty"`
	Username          string            `json:"username"`
	Password          string            `json:"password"`
	TOTPSecret        string            `json:"totp_secret"`
	Fields            map[string]string `json:"fields"`
	APITest           *APITestReceipt   `json:"api_test_receipt,omitempty"`
	ManualLoginStatus *string           `json:"manual_login_status,omitempty"`
}

type DraftInput struct {
	RecordID           *int64    `json:"record_id"`
	BaseVersion        *int64    `json:"base_version"`
	Form               DraftForm `json:"form"`
	ImportText         string    `json:"import_text"`
	PendingImportNotes *string   `json:"pending_import_notes"`
	Revision           int64     `json:"revision"`
}

type Draft struct {
	ID string `json:"id"`
	DraftInput
	UpdatedAt string `json:"updated_at"`
}

// DraftSummary intentionally excludes passwords, seeds, fields and pasted source text.
type DraftSummary struct {
	ID          string `json:"id"`
	RecordID    *int64 `json:"record_id"`
	BaseVersion *int64 `json:"base_version"`
	Prefix      string `json:"prefix"`
	Username    string `json:"username"`
	GroupID     int64  `json:"group_id"`
	Revision    int64  `json:"revision"`
	UpdatedAt   string `json:"updated_at"`
}

type DraftConflictError struct{ Current Draft }

func (e *DraftConflictError) Error() string { return "draft revision conflict" }

var ErrDraftDeleted = errors.New("draft deleted")

const MaxDraftBytes = 1 << 20
const maxDraftRevision = 1<<53 - 1 // The browser must be able to represent revisions exactly.

var draftIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

const draftColumns = `id, user_id, record_id, base_version, revision, form, import_text, pending_import_notes, updated_at, deleted`

func scanDraft(row interface{ Scan(...any) error }) (Draft, int64, bool, error) {
	var d Draft
	var userID int64
	var recordID, baseVersion sql.NullInt64
	var pending sql.NullString
	var form string
	var deleted bool
	err := row.Scan(&d.ID, &userID, &recordID, &baseVersion, &d.Revision, &form, &d.ImportText, &pending, &d.UpdatedAt, &deleted)
	if err != nil {
		return d, userID, deleted, err
	}
	if recordID.Valid {
		d.RecordID = &recordID.Int64
	}
	if baseVersion.Valid {
		d.BaseVersion = &baseVersion.Int64
	}
	if pending.Valid {
		d.PendingImportNotes = &pending.String
	}
	if err := json.Unmarshal([]byte(form), &d.Form); err != nil {
		return d, userID, deleted, err
	}
	if d.Form.Fields == nil {
		d.Form.Fields = map[string]string{}
	}
	return d, userID, deleted, nil
}

func (s *Store) GetDraft(ctx context.Context, userID int64, id string) (Draft, error) {
	id = strings.ToLower(id)
	if !draftIDPattern.MatchString(id) {
		return Draft{}, ErrNotFound
	}
	d, _, _, err := scanDraft(s.db.QueryRowContext(ctx, `SELECT `+draftColumns+` FROM record_draft WHERE id = ? AND user_id = ? AND deleted = 0`, id, userID))
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return d, err
}

// ListDrafts filters by record when supplied; zero selects new-record drafts, nil selects all.
func (s *Store) ListDrafts(ctx context.Context, userID int64, recordID *int64) ([]DraftSummary, error) {
	query := `SELECT id, record_id, base_version, coalesce(json_extract(form, '$.prefix'), ''),
		json_extract(form, '$.username'), json_extract(form, '$.group_id'), revision, updated_at
		FROM record_draft WHERE user_id = ? AND deleted = 0`
	args := []any{userID}
	if recordID != nil {
		if *recordID == 0 {
			query += ` AND record_id IS NULL`
		} else if *recordID > 0 {
			query += ` AND record_id = ?`
			args = append(args, *recordID)
		} else {
			return nil, invalid("草稿记录编号无效")
		}
	}
	rows, err := s.db.QueryContext(ctx, query+` ORDER BY updated_at DESC, id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DraftSummary{}
	for rows.Next() {
		var d DraftSummary
		var record, version sql.NullInt64
		if err := rows.Scan(&d.ID, &record, &version, &d.Prefix, &d.Username, &d.GroupID, &d.Revision, &d.UpdatedAt); err != nil {
			return nil, err
		}
		if record.Valid {
			d.RecordID = &record.Int64
		}
		if version.Valid {
			d.BaseVersion = &version.Int64
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func validateDraft(id string, in DraftInput) error {
	if !draftIDPattern.MatchString(id) {
		return invalid("草稿编号必须是 UUID")
	}
	if in.Revision <= 0 || in.Revision > maxDraftRevision {
		return invalid("草稿版本无效")
	}
	if in.RecordID != nil && *in.RecordID <= 0 || in.BaseVersion != nil && *in.BaseVersion <= 0 {
		return invalid("草稿关联记录或版本无效")
	}
	if len(in.Form.Fields) > 2048 {
		return invalid("草稿字段过多")
	}
	for key := range in.Form.Fields {
		if len(key) > 128 {
			return invalid("草稿字段编号过长")
		}
	}
	encoded, err := json.Marshal(in)
	if err != nil {
		return err
	}
	if len(encoded) > MaxDraftBytes {
		return invalid("草稿内容超过 1 MiB")
	}
	return nil
}

// PutDraft serializes autosaves and keeps the newest revision even when requests arrive out of order.
func (s *Store) PutDraft(ctx context.Context, userID int64, id string, in DraftInput) (Draft, error) {
	id = strings.ToLower(id)
	if in.Form.Fields == nil {
		in.Form.Fields = map[string]string{}
	}
	if err := validateDraft(id, in); err != nil {
		return Draft{}, err
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.beginDesktopWrite(ctx)
	if err != nil {
		return Draft{}, err
	}
	defer tx.Rollback()
	current, owner, deleted, err := scanDraft(tx.QueryRowContext(ctx, `SELECT `+draftColumns+` FROM record_draft WHERE id = ?`, id))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return Draft{}, err
	}
	if err == nil {
		if owner != userID {
			return Draft{}, ErrNotFound
		}
		if deleted {
			return Draft{}, ErrDraftDeleted
		}
		if in.Revision <= current.Revision {
			before, _ := json.Marshal(current.DraftInput)
			after, _ := json.Marshal(in)
			if in.Revision == current.Revision && bytes.Equal(before, after) {
				return current, nil
			}
			return Draft{}, &DraftConflictError{Current: current}
		}
	}
	d := Draft{ID: id, DraftInput: in, UpdatedAt: time.Now().UTC().Format(time.RFC3339Nano)}
	form, err := json.Marshal(in.Form)
	if err != nil {
		return Draft{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO record_draft (id, user_id, record_id, base_version, revision, form, import_text, pending_import_notes, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET record_id = excluded.record_id, base_version = excluded.base_version,
		revision = excluded.revision, form = excluded.form, import_text = excluded.import_text,
		pending_import_notes = excluded.pending_import_notes, updated_at = excluded.updated_at`,
		id, userID, in.RecordID, in.BaseVersion, in.Revision, string(form), in.ImportText, in.PendingImportNotes, d.UpdatedAt)
	if err != nil {
		return Draft{}, err
	}
	if err := commitDesktopWrite(ctx, tx); err != nil {
		return Draft{}, err
	}
	return d, nil
}

// DeleteDraft leaves a content-free tombstone so delayed autosaves cannot recreate a discarded draft.
func (s *Store) DeleteDraft(ctx context.Context, userID int64, id string, revision *int64) error {
	id = strings.ToLower(id)
	if !draftIDPattern.MatchString(id) {
		return ErrNotFound
	}
	if revision != nil && (*revision <= 0 || *revision > maxDraftRevision) {
		return invalid("草稿版本无效")
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.beginDesktopWrite(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	current, owner, deleted, err := scanDraft(tx.QueryRowContext(ctx, `SELECT `+draftColumns+` FROM record_draft WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		lastRevision := int64(1)
		if revision != nil {
			lastRevision = *revision
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO record_draft (id, user_id, revision, form, updated_at, deleted)
			VALUES (?, ?, ?, '{}', ?, 1)`, id, userID, lastRevision, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			return err
		}
		return commitDesktopWrite(ctx, tx)
	}
	if err == nil && owner != userID {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if deleted {
		return nil
	}
	if revision != nil && *revision != current.Revision {
		return &DraftConflictError{Current: current}
	}
	_, err = tx.ExecContext(ctx, `UPDATE record_draft SET deleted = 1, record_id = NULL, base_version = NULL,
		form = '{}', import_text = '', pending_import_notes = NULL, updated_at = ? WHERE id = ?`, time.Now().UTC().Format(time.RFC3339Nano), id)
	if err != nil {
		return err
	}
	return commitDesktopWrite(ctx, tx)
}
