package store

import "context"

// UpdateDesktopLogin changes only the login fields. Replaying a full edit form
// could reclassify the group or rewrite fields hidden from the desktop view.
func (s *Store) UpdateDesktopLogin(ctx context.Context, userID, id, version int64, password, totp string) error {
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
	if old.deletedAt.Valid || old.version != version {
		return ErrConflict
	}
	if old.password == password && old.totp == totp {
		return nil
	}
	if _, err = tx.ExecContext(ctx, `UPDATE record SET password=?,totp_secret=?,version=version+1,
		updated_by=?,updated_at=? WHERE id=?`, password, totp, userID, now(), id); err != nil {
		return err
	}
	// The credential trigger can also reset the verified login status.
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return err
	}
	changes := loginStatusHistory(s.diff(old, r), old.loginStatus, r.loginStatus)
	if err = addHistory(ctx, tx, &id, userID, "update", changes); err != nil {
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
