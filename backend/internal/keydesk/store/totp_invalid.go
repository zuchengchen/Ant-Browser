package store

import (
	"context"
	"encoding/json"
	"time"
)

// SetTotpInvalid records that OpenAI rejected this record's authenticator seed.
// The flag stays on this desktop copy and is cleared when the seed changes.
func (s *Store) SetTotpInvalid(ctx context.Context, id int64, invalid bool) error {
	if !s.totpInvalid {
		return nil
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	if invalid {
		_, err := s.db.ExecContext(ctx, `INSERT INTO ant_totp_invalid(record_id, marked_at) VALUES(?, ?)
			ON CONFLICT(record_id) DO UPDATE SET marked_at=excluded.marked_at`, id, time.Now().UTC().Format(time.RFC3339))
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM ant_totp_invalid WHERE record_id=?`, id)
	return err
}

// LoadTotpInvalid attaches the local flag for the seed in this detail response.
func (s *Store) LoadTotpInvalid(ctx context.Context, rec *Record) error {
	if !s.totpInvalid || rec.TOTPSecret == nil {
		return nil
	}
	return s.db.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM ant_totp_invalid t JOIN record r ON r.id = t.record_id
		WHERE t.record_id = ? AND r.totp_secret = ?
	)`, rec.ID, *rec.TOTPSecret).Scan(&rec.TotpInvalid)
}

func (s *Store) applyTotpInvalid(ctx context.Context, recs []Record) error {
	if !s.totpInvalid || len(recs) == 0 {
		return nil
	}
	ids := make([]int64, len(recs))
	for i, rec := range recs {
		ids[i] = rec.ID
	}
	payload, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT record_id FROM ant_totp_invalid WHERE record_id IN (SELECT value FROM json_each(?))`, string(payload))
	if err != nil {
		return err
	}
	defer rows.Close()
	flagged := make(map[int64]bool, len(recs))
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return err
		}
		flagged[id] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range recs {
		recs[i].TotpInvalid = flagged[recs[i].ID]
	}
	return nil
}
