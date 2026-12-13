// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"strings"
)

// DuplicateEmailGroup describes matches without returning any stored credentials.
type DuplicateEmailGroup struct {
	Name    string `json:"name"`
	Count   int    `json:"count"`
	Deleted bool   `json:"deleted,omitempty"`
}

type DuplicateEmailError struct {
	Groups []DuplicateEmailGroup
}

func (e *DuplicateEmailError) Error() string { return "duplicate_email" }

// DuplicateEmailGroups looks across all records, including those in the trash.
// The caller may exclude the record it is editing. Only the username, not its
// display prefix, is compared.
func (s *Store) DuplicateEmailGroups(ctx context.Context, username string, excludeID int64) ([]DuplicateEmailGroup, error) {
	return duplicateEmailGroups(ctx, s.db, username, excludeID)
}

func duplicateEmailGroups(ctx context.Context, q queryer, username string, excludeID int64) ([]DuplicateEmailGroup, error) {
	groups := []DuplicateEmailGroup{}
	username = strings.TrimSpace(username)
	if accountEmail(username) == "" {
		return groups, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT CASE WHEN r.deleted_at IS NULL THEN g.name ELSE '已删除' END AS group_name,
		COUNT(*), r.deleted_at IS NOT NULL AS deleted
		FROM record r JOIN grp g ON g.id = r.group_id
		WHERE r.username = ? COLLATE NOCASE AND r.id <> ?
		GROUP BY CASE WHEN r.deleted_at IS NULL THEN g.id END
		ORDER BY deleted, group_name COLLATE NOCASE, g.id`, username, excludeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var group DuplicateEmailGroup
		if err := rows.Scan(&group.Name, &group.Count, &group.Deleted); err != nil {
			return nil, err
		}
		groups = append(groups, group)
	}
	return groups, rows.Err()
}

// Check within the save transaction so two simultaneous saves cannot both miss
// an unconfirmed duplicate, even if their earlier form checks found no matches.
func checkDuplicateEmail(ctx context.Context, q queryer, username string, excludeID int64) error {
	groups, err := duplicateEmailGroups(ctx, q, username, excludeID)
	if err != nil {
		return err
	}
	if len(groups) != 0 {
		return &DuplicateEmailError{Groups: groups}
	}
	return nil
}
