package store

import (
	"context"
	"strings"
)

// UpdateDesktopRebind deliberately updates just the bound record's username.
// A full form replacement could revert a password change or reclassify a group.
func (s *Store) UpdateDesktopRebind(ctx context.Context, userID, id, version int64, uid, from, to string) error {
	if accountEmail(from) == "" || accountEmail(to) == "" || strings.TrimSpace(to) != to {
		return ErrInvalid
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	old, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return err
	}
	if old.deletedAt.Valid || old.version != version || !strings.EqualFold(old.username, from) {
		return ErrConflict
	}
	if _, err = tx.ExecContext(ctx, `UPDATE record SET username=?,version=version+1,
		updated_by=?,updated_at=? WHERE id=?`, to, userID, now(), id); err != nil {
		return err
	}
	// Both login verification and scheduling can be invalidated by the rename.
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return err
	}
	changes := loginStatusHistory(s.diff(old, r), old.loginStatus, r.loginStatus)
	if old.schedulable != r.schedulable {
		changes = append(changes, schedulingChange(old.schedulable, r.schedulable))
	}
	if err = addHistory(ctx, tx, &id, userID, "update", changes); err != nil {
		return err
	}
	entry, err := s.indexRecord(ctx, tx, id, r.meta(), r.fields)
	if err != nil {
		return err
	}
	// Never acknowledge an unqueued local change, even if the journal trigger
	// is missing. The pending operation must belong to this exact transaction.
	var queued bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desk_pending
		WHERE op=(SELECT op FROM desktop_context) AND kind='record' AND id=? AND uid=?
		AND json_extract(next,'$.username')=? AND json_extract(next,'$.version')=?)`,
		id, uid, to, version+1).Scan(&queued)
	if err != nil {
		return err
	}
	if !queued {
		return ErrConflict
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.search.put(map[int64]searchEntry{id: entry})
	return nil
}
