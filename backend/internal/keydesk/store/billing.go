// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	billingDateRole       = "billing_date"
	billingInvoiceRole    = "billing_invoice"
	billingCardLast4Role  = "billing_card_last4"
	billingCardExpiryRole = "billing_card_expiry"
	billingChargedRole    = "billing_amount_charged"
	billingPostalCodeRole = "billing_postal_code"
)

var billingFieldRolesV35 = []FieldRole{
	{billingDateRole, "日期", []string{FieldDate}},
	{billingInvoiceRole, "发票", []string{FieldText}},
	{billingCardLast4Role, "卡号后4位", []string{FieldSecret}},
	{billingCardExpiryRole, "卡过期时间", []string{FieldSecret}},
	{billingChargedRole, "Amount charged", []string{FieldNumber}},
	{billingPostalCodeRole, "邮编", []string{FieldSecret}},
}

var billingFieldRoles = func() []FieldRole {
	roles := slices.Clone(billingFieldRolesV35)
	for i := range roles {
		if roles[i].Key == billingChargedRole {
			roles[i].Types = []string{FieldText}
		}
	}
	return roles
}()

// IsBillingRole identifies fields that belong to a record's billing section, not its account list or exports.
func IsBillingRole(role string) bool { return strings.HasPrefix(role, "billing_") }

var billingLast4 = regexp.MustCompile(`^[0-9]{4}$`)

// Card expiry has no day. Accept both the stored year-month and the card's month/year notation.
func billingExpiry(value string) (string, bool) {
	if month, year, ok := strings.Cut(value, "/"); ok {
		if len(year) == 2 {
			year = "20" + year
		}
		value = year + "-" + month
	}
	_, err := time.Parse("2006-01", value)
	return value, err == nil && len(value) == 7 && !strings.HasPrefix(value, "0000-")
}

const billingFieldsMigration = "-- v35: add dedicated billing fields without changing record values (Go migration)"

func migrateBillingFields(ctx context.Context, tx *sql.Tx) error {
	config, err := readBusiness(ctx, tx)
	if err != nil {
		return err
	}
	// Use new fields even if a generic field has the same name; its values may not be billing data.
	for _, role := range billingFieldRolesV35 {
		if config.FieldRoles[role.Key] != 0 {
			continue
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO field_def (id, name, type, sort)
			VALUES (desk_id(), ?, ?, (SELECT coalesce(max(sort), 0) + 1 FROM field_def))`, role.Label, role.Types[0])
		if err != nil {
			return err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return err
		}
		config.FieldRoles[role.Key] = id
	}
	return saveBusiness(ctx, tx, config)
}

const billingChargedTextMigration = "-- v36: preserve charged amounts as free-form text (Go migration)"

func migrateBillingChargedText(ctx context.Context, tx *sql.Tx) error {
	config, err := readBusiness(ctx, tx)
	if err != nil {
		return err
	}
	id := config.FieldRoles[billingChargedRole]
	if id == 0 {
		return nil
	}
	res, err := tx.ExecContext(ctx, `UPDATE field_def SET type = ? WHERE id = ? AND type = ?`, FieldText, id, FieldNumber)
	if err != nil {
		return err
	}
	if changed, err := res.RowsAffected(); err != nil || changed == 0 {
		return err
	}

	// Preserve the saved JSON number exactly, without rounding it in a SQL cast.
	key := strconv.FormatInt(id, 10)
	path := `$."` + key + `"`
	rows, err := tx.QueryContext(ctx, `SELECT id, fields FROM record WHERE json_type(fields, ?) IN ('integer', 'real')`, path)
	if err != nil {
		return err
	}
	defer rows.Close()
	type change struct {
		id     int64
		amount string
	}
	var changes []change
	for rows.Next() {
		var rowID int64
		var raw []byte
		if err := rows.Scan(&rowID, &raw); err != nil {
			return err
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return err
		}
		changes = append(changes, change{rowID, string(fields[key])})
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	// Only changed records need a new version. The billing role stays out of the search index.
	// Draft fields are already strings, so drafts and the audit history need no rewrite.
	for _, c := range changes {
		if _, err := tx.ExecContext(ctx, `UPDATE record SET fields = json_set(fields, ?, ?), version = version + 1 WHERE id = ?`, path, c.amount, c.id); err != nil {
			return err
		}
	}
	return nil
}
