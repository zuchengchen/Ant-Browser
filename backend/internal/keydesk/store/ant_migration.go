// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
)

const antWeeklyHistoryMigration = "-- v19: normalize Ant snapshot schema across v18 preview builds and retain the last observed weekly value"

// Some v18 preview databases have only the raw snapshot JSON. Other v18 builds
// already wrote the history columns. Keep every surviving reading in both layouts.
func (s *Store) migrateAntWeeklyHistory(ctx context.Context, tx *sql.Tx) error {
	for _, col := range []struct{ name, ddl string }{{"last_weekly_checked_at", "ALTER TABLE ant_snapshot ADD COLUMN last_weekly_checked_at TEXT"}, {"last_weekly_remaining", "ALTER TABLE ant_snapshot ADD COLUMN last_weekly_remaining REAL"}} {
		var present int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM pragma_table_info('ant_snapshot') WHERE name=?`, col.name).Scan(&present); err != nil {
			return err
		}
		if present == 0 {
			if _, err := tx.ExecContext(ctx, col.ddl); err != nil {
				return err
			}
		}
	}
	_, err := tx.ExecContext(ctx, `UPDATE ant_snapshot SET
 last_weekly_checked_at=coalesce(last_weekly_checked_at,json_extract(snapshot,'$.checked_at')),
 last_weekly_remaining=coalesce(last_weekly_remaining,json_extract(snapshot,'$.weekly_remaining_percent'))
 WHERE (last_weekly_checked_at IS NULL OR last_weekly_remaining IS NULL) AND json_valid(snapshot)
 AND json_type(snapshot,'$.weekly_remaining_percent') IN ('integer','real')
 AND json_extract(snapshot,'$.weekly_remaining_percent') BETWEEN 0 AND 100
 AND json_type(snapshot,'$.checked_at')='text' AND length(json_extract(snapshot,'$.checked_at'))>0`)
	return err
}
