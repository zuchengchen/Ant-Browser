package store

import (
	"context"
	"database/sql"
	"errors"
)

// DesktopMailbox follows the signed-open rules, including the fallback to
// existing notes when the record has not claimed inventory.
func (s *Store) DesktopMailbox(ctx context.Context, id, version int64) (string, string, string, error) {
	var email, line string
	err := s.db.QueryRowContext(ctx, "SELECT email,source_line FROM outlook_mailbox WHERE record_id=? AND record_version<=?", id, version).Scan(&email, &line)
	if errors.Is(err, sql.ErrNoRows) {
		a, p, u, _, err := s.notedOutlookMailbox(ctx, s.db, id)
		return a, p, u, err
	}
	if err != nil {
		return "", "", "", err
	}
	a, p, u, ok := assignedOutlookMailboxCredentials(email, line)
	if !ok {
		return "", "", "", ErrInvalid
	}
	return a, p, u, nil
}
