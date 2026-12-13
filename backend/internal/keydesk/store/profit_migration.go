// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

const splitProfitMigration = "-- v24: account and API profit"

func migrateSplitProfit(ctx context.Context, tx *sql.Tx) error {
	c, err := readBusiness(ctx, tx)
	if err != nil {
		return err
	}
	// On a fresh database or a direct upgrade from v3, initBusiness has not run yet.
	if c.Version == 0 && c.FieldRoles["settled"] == 0 {
		var id int64
		err := tx.QueryRowContext(ctx, `SELECT id FROM field_def WHERE name = '盈利已结算' AND type = 'select' AND archived = 0
			AND '是' IN (SELECT value FROM json_each(options)) AND '否' IN (SELECT value FROM json_each(options))
			ORDER BY sort, id LIMIT 1`).Scan(&id)
		if err == nil {
			c.FieldRoles["settled"] = id
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE field_def SET name = '账号盈利已结算' WHERE id = ? AND name = '盈利已结算'
		AND NOT EXISTS (SELECT 1 FROM field_def WHERE name = '账号盈利已结算' AND archived = 0)`, c.FieldRoles["settled"]); err != nil {
		return err
	}
	for _, f := range []struct{ role, name, typ, options string }{
		{"settled", "账号盈利已结算", FieldSelect, `["是","否"]`},
		{"api_profit", "API 盈利", FieldNumber, `[]`},
		{"api_settled", "API 盈利已结算", FieldSelect, `["否","是"]`},
	} {
		if c.FieldRoles[f.role] != 0 {
			continue
		}
		// A similarly named custom field may contain unrelated amounts or statuses.
		name := f.name
		for n := 2; ; n++ {
			var exists bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM field_def WHERE name = ? AND archived = 0)`, name).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				break
			}
			name = fmt.Sprintf("%s（%d）", f.name, n)
		}
		result, err := tx.ExecContext(ctx, `INSERT INTO field_def (id, name, type, options, sort)
			VALUES (desk_id(), ?, ?, ?, (SELECT coalesce(max(sort), 0) + 1 FROM field_def))`, name, f.typ, f.options)
		if err != nil {
			return err
		}
		if c.FieldRoles[f.role], err = result.LastInsertId(); err != nil {
			return err
		}
	}
	return saveBusiness(ctx, tx, c)
}
