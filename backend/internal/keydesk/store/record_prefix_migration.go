// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"strings"
	"unicode/utf8"
)

const recordPrefixMigration = `ALTER TABLE record ADD COLUMN prefix TEXT NOT NULL DEFAULT '';`
const legacyManualReviewPrefix = "人工审核，邮箱未改"

func splitLegacyRecordUsername(username string) (string, bool) {
	username = strings.TrimSpace(username)
	separator := strings.IndexAny(username, "：:")
	if separator < 0 {
		return "", false
	}
	label := strings.ReplaceAll(username[:separator], ",", "，")
	before, after, _ := strings.Cut(label, "，")
	if strings.TrimSpace(before)+"，"+strings.TrimSpace(after) != legacyManualReviewPrefix {
		return "", false
	}
	_, size := utf8.DecodeRuneInString(username[separator:])
	email := strings.TrimSpace(username[separator+size:])
	return email, accountEmail(email) != ""
}

func (s *Store) migrateRecordPrefixes(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, recordPrefixMigration); err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT id, username, login_status FROM record WHERE username LIKE '%人工审核%'`)
	if err != nil {
		return err
	}
	type change struct {
		id                 int64
		email, loginStatus string
	}
	var changes []change
	for rows.Next() {
		var c change
		var username string
		if err := rows.Scan(&c.id, &username, &c.loginStatus); err != nil {
			rows.Close()
			return err
		}
		email, ok := splitLegacyRecordUsername(username)
		if ok {
			c.email = email
			changes = append(changes, c)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(changes) == 0 {
		return err
	}
	// Include deleted records and protect open editors from saving a stale username.
	// Keep record authors, timestamps, and historical audit entries unchanged.
	for _, c := range changes {
		if _, err := tx.ExecContext(ctx, `UPDATE record SET prefix = ?, username = ?, version = version + 1 WHERE id = ?`, legacyManualReviewPrefix, c.email, c.id); err != nil {
			return err
		}
		// The old label was not a login identifier. Keep the saved judgment for the
		// same email, but let the identity-change triggers retire any stale receipts.
		if c.loginStatus != "unverified" {
			if _, err := tx.ExecContext(ctx, `UPDATE record SET login_status = ? WHERE id = ?`, c.loginStatus, c.id); err != nil {
				return err
			}
		}
	}
	s.recordColumns = rawColsBeforeLoggedIn
	if err := s.fields.load(ctx, tx); err != nil {
		return err
	}
	_, err = s.reindexWhere(ctx, tx, `r.prefix = ?`, legacyManualReviewPrefix)
	return err
}
