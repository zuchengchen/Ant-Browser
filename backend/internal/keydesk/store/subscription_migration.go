// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

const subscriptionTiersMigration = "-- v8: Pro100/Pro200/Pro500 subscription tiers (Go data migration)"

func renamedSubscriptionTier(value string) string {
	switch strings.ToLower(strings.Join(strings.Fields(value), "")) {
	case "pro10x", "pro100":
		return "Pro100"
	case "pro20x", "pro200":
		return "Pro200"
	case "pro50x", "pro500":
		return "Pro500"
	default:
		return value
	}
}

// Only the bound subscription field changes, including archived and deleted data.
// Audit entries retain their original text; version bumps protect open edit forms.
func (s *Store) migrateSubscriptionTiers(ctx context.Context, tx *sql.Tx) error {
	var id int64
	var optionsJSON string
	err := tx.QueryRowContext(ctx, `SELECT id, options FROM field_def
		WHERE type = 'select' AND id = (SELECT json_extract(value, '$.field_roles.subscription')
		FROM meta WHERE key = 'business_config')`).Scan(&id, &optionsJSON)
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
	for i, value := range options {
		options[i] = renamedSubscriptionTier(value)
	}
	encoded, err := json.Marshal(cleanOptions(FieldSelect, options))
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE field_def SET options = ? WHERE id = ?`, string(encoded), id); err != nil {
		return err
	}
	if err := s.fields.load(ctx, tx); err != nil {
		return err
	}
	path := `$."` + strconv.FormatInt(id, 10) + `"`
	rows, err := tx.QueryContext(ctx, `SELECT id, json_extract(fields, ?) FROM record WHERE json_type(fields, ?) = 'text'`, path, path)
	if err != nil {
		return err
	}
	type change struct {
		id    int64
		value string
	}
	var changes []change
	for rows.Next() {
		var recordID int64
		var value string
		if err := rows.Scan(&recordID, &value); err != nil {
			rows.Close()
			return err
		}
		if renamed := renamedSubscriptionTier(value); renamed != value {
			changes = append(changes, change{recordID, renamed})
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, c := range changes {
		if _, err := tx.ExecContext(ctx, `UPDATE record SET fields = json_set(fields, ?, ?), version = version + 1 WHERE id = ?`, path, c.value, c.id); err != nil {
			return err
		}
		if _, err := s.reindexWhere(ctx, tx, `r.id = ?`, c.id); err != nil {
			return err
		}
	}
	return nil
}
