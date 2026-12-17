package store

import "context"

// DesktopLoginReview records both inputs to an explicit review inside the
// encrypted local vault. It is independent of the synchronized record history.
type DesktopLoginReview struct {
	Token, Device, Body string
}

// UpdateDesktopLogin changes only the login fields. Replaying a full edit form
// could reclassify the group or rewrite fields hidden from the desktop view.
func (s *Store) UpdateDesktopLogin(ctx context.Context, userID, id, version int64, password, totp string) error {
	return s.updateDesktopLogin(ctx, userID, id, version, password, totp, nil)
}

func (s *Store) ReviewDesktopLogin(ctx context.Context, userID, id, version int64, password, totp string, review DesktopLoginReview) error {
	return s.updateDesktopLogin(ctx, userID, id, version, password, totp, &review)
}

func (s *Store) updateDesktopLogin(ctx context.Context, userID, id, version int64, password, totp string, review *DesktopLoginReview) error {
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
	if review != nil {
		if _, err = tx.ExecContext(ctx, `INSERT INTO desk_legacy_login(token,record_id,at,actor,device,body) VALUES(?,?,?,?,?,?)`,
			review.Token, id, now(), userID, review.Device, review.Body); err != nil {
			return err
		}
	}
	if old.password == password && old.totp == totp {
		return tx.Commit()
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
	var queued bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(
		SELECT 1 FROM desk_pending p JOIN desktop_context c USING(op)
		JOIN desktop_head h ON h.kind=p.kind AND h.id=p.id AND h.uid=p.uid
		WHERE c.id=1 AND p.kind='record' AND p.id=CAST(? AS TEXT)
		AND json_extract(p.next,'$.password')=? AND json_extract(p.next,'$.totp_secret')=?
		AND json_extract(p.next,'$.version')=?)`, id, password, totp, r.version).Scan(&queued)
	if err != nil {
		return err
	}
	if !queued {
		return ErrConflict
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
