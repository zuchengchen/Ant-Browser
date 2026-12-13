// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
)

const intelligenceStatusMigration = "-- v10: normal intelligence status becomes 不降智 (Go data migration)"

func (s *Store) migrateIntelligenceStatus(ctx context.Context, tx *sql.Tx) error {
	config, err := readBusiness(ctx, tx)
	if err != nil {
		return err
	}
	id := config.FieldRoles["intelligence"]
	if id == 0 && config.Version == 0 {
		// Fresh installs and pre-v4 databases bind their original fields after migrations.
		err := tx.QueryRowContext(ctx, `SELECT id FROM field_def WHERE name = '智商情况'
			AND type = 'select' AND archived = 0 ORDER BY sort, id LIMIT 1`).Scan(&id)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	var optionsJSON string
	err = tx.QueryRowContext(ctx, `SELECT options FROM field_def WHERE id = ? AND type = 'select'`, id).Scan(&optionsJSON)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var options []string
	if err := json.Unmarshal([]byte(optionsJSON), &options); err != nil {
		return err
	}
	for i, option := range options {
		if option == "正常" {
			options[i] = "不降智"
		}
	}
	encoded, err := json.Marshal(cleanOptions(FieldSelect, options))
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE field_def SET options = ? WHERE id = ?`, string(encoded), id); err != nil {
		return err
	}
	// Include archived fields and deleted records, preserving authors, times, and audit text.
	path := `$."` + strconv.FormatInt(id, 10) + `"`
	result, err := tx.ExecContext(ctx, `UPDATE record
		SET fields = json_set(fields, ?, '不降智'), version = version + 1
		WHERE json_extract(fields, ?) = '正常'`, path, path)
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil || changed == 0 {
		return err
	}
	if err := s.fields.load(ctx, tx); err != nil {
		return err
	}
	_, err = s.reindexWhere(ctx, tx, `json_extract(r.fields, ?) = '不降智'`, path)
	return err
}
