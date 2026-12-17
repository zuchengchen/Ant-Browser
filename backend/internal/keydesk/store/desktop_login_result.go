package store

import "context"

// UpdateDesktopLoginResult is for a verified local receipt, never a form edit.
// The desktop records the sync constraint in the same transaction as the edit.
// The constraint must survive a restart or an older server could merge a result
// into a newer credential version.
func (s *Store) UpdateDesktopLoginResult(ctx context.Context, userID, id, version int64, before, result string, clearTotp bool) error {
	if result != "success" && result != "rejected" {
		return ErrInvalid
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	updated, err := tx.ExecContext(ctx, `UPDATE record SET login_status=?,version=version+1,updated_by=?,updated_at=?
		WHERE id=? AND deleted_at IS NULL AND version=? AND login_status=? AND login_status<>?`, result, userID, now(), id, version, before, result)
	if err != nil {
		return err
	}
	if n, err := updated.RowsAffected(); err != nil || n != 1 {
		return ErrConflict
	}
	marked, err := tx.ExecContext(ctx, `INSERT INTO desk_login_results(op)
		SELECT p.op FROM desk_pending p JOIN desktop_context d USING(op)
		WHERE d.id=1 AND p.kind='record' AND p.id=CAST(? AS TEXT)`, id)
	if err != nil {
		return err
	}
	if n, err := marked.RowsAffected(); err != nil || n != 1 {
		return ErrConflict
	}
	if err := addHistory(ctx, tx, &id, userID, "update", loginStatusHistory(nil, before, result)); err != nil {
		return err
	}
	if clearTotp && s.totpInvalid {
		if _, err := tx.ExecContext(ctx, "DELETE FROM ant_totp_invalid WHERE record_id=?", id); err != nil {
			return err
		}
	}
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return err
	}
	entry, err := s.indexRecord(ctx, tx, id, r.meta(), r.fields)
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.search.put(map[int64]searchEntry{id: entry})
	return nil
}
