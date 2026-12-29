// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/mail"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Record is a credential entry. Password and TOTPSecret are nil in list views, where
// secret-type field values are also omitted.
type Record struct {
	ID                  int64          `json:"id"`
	GroupID             int64          `json:"group_id"`
	Prefix              string         `json:"prefix"`
	Username            string         `json:"username"`
	HasPassword         bool           `json:"has_password"`
	HasTOTP             bool           `json:"has_totp"`
	HasAPIKey           bool           `json:"has_api_key"`
	LoginStatus         string         `json:"login_status"`
	LoggedIn            bool           `json:"logged_in"`
	Refunded            bool           `json:"refunded"`
	Schedulable         bool           `json:"schedulable"`
	SchedulableKnown    bool           `json:"schedulable_known"`
	Password            *string        `json:"password,omitempty"`
	TOTPSecret          *string        `json:"totp_secret,omitempty"`
	Fields              map[string]any `json:"fields"`
	APITest             *APITestResult `json:"api_test,omitempty"`
	Version             int64          `json:"version"`
	CreatedBy           string         `json:"created_by"`
	CreatedAt           string         `json:"created_at"`
	UpdatedBy           string         `json:"updated_by"`
	UpdatedAt           string         `json:"updated_at"`
	DeletedAt           *string        `json:"deleted_at"`
	OutlookMailboxUsed  bool           `json:"outlook_mailbox_used,omitempty"`
	OutlookMailboxEmail string         `json:"outlook_mailbox_email,omitempty"`
	TotpInvalid         bool           `json:"totp_invalid,omitempty"`
}

// RecordInput is the editable part of a record.
type RecordInput struct {
	GroupID             int64           `json:"group_id"`
	Deleted             *bool           `json:"deleted,omitempty"`
	Prefix              *string         `json:"prefix,omitempty"` // An omitted prefix keeps the existing value on update.
	Username            string          `json:"username"`
	Password            string          `json:"password"`
	TOTPSecret          string          `json:"totp_secret"`
	Fields              map[string]any  `json:"fields"`
	APITest             *APITestReceipt `json:"api_test_receipt,omitempty"`
	ManualLoginStatus   *string         `json:"manual_login_status,omitempty"`
	AllowDuplicateEmail bool            `json:"allow_duplicate_email,omitempty"`
}

// ConflictError is returned when an update carries a stale version.
type ConflictError struct{ Current Record }

func (e *ConflictError) Error() string { return "conflict" }
func (e *ConflictError) Unwrap() error { return ErrConflict }

// Change is one field difference in a history entry.
type Change struct {
	Field  string `json:"field"`
	Label  string `json:"label"`
	Old    any    `json:"old"`
	New    any    `json:"new"`
	Secret bool   `json:"secret,omitempty"`
}

// HistoryEntry is one audited action.
type HistoryEntry struct {
	ID       int64    `json:"id"`
	RecordID *int64   `json:"record_id"`
	Action   string   `json:"action"`
	User     string   `json:"user"`
	At       string   `json:"at"`
	Changes  []Change `json:"changes"`
}

func accountEmail(email string) string {
	email = strings.TrimSpace(email)
	a, err := mail.ParseAddress(email)
	if err != nil || len(email) > 254 || a.Address != email || strings.ContainsAny(email, "\r\n ") {
		return ""
	}
	return strings.ToLower(email)
}

func invalid(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, a...))
}

// raw is the stored form of a record.
type raw struct {
	id                   int64
	groupID              int64
	groupName            string
	prefix               string
	username, password   string
	totp, fieldsJSON     string
	loginStatus          string
	loggedIn             bool
	refunded             bool
	schedulable          sql.NullBool
	version              int64
	createdBy, updatedBy sql.NullString
	creatorID            sql.NullInt64
	createdAt, updatedAt string
	deletedAt            sql.NullString
	fields               map[string]any
}

const rawCols = `r.id, r.group_id, g.name, r.username, r.password, r.totp_secret, r.fields, r.version,
	cu.username, r.created_at, uu.username, r.updated_at, r.deleted_at, r.created_by`

const rawColsWithPrefix = rawCols + ",r.login_status,r.prefix"
const rawColsBeforeLoggedIn = rawColsWithPrefix + ",0,0,NULL"

const rawFrom = ` FROM record r JOIN grp g ON g.id = r.group_id
	LEFT JOIN users cu ON cu.id = r.created_by LEFT JOIN users uu ON uu.id = r.updated_by`

func scanRaw(sc interface{ Scan(...any) error }) (raw, error) {
	var r raw
	err := sc.Scan(&r.id, &r.groupID, &r.groupName, &r.username, &r.password, &r.totp, &r.fieldsJSON, &r.version,
		&r.createdBy, &r.createdAt, &r.updatedBy, &r.updatedAt, &r.deletedAt, &r.creatorID, &r.loginStatus, &r.prefix, &r.loggedIn, &r.refunded, &r.schedulable)
	if err != nil {
		return r, err
	}
	r.fields = map[string]any{}
	if err := json.Unmarshal([]byte(r.fieldsJSON), &r.fields); err != nil {
		return r, fmt.Errorf("record %d: bad fields json: %w", r.id, err)
	}
	return r, nil
}

func (s *Store) getRaw(ctx context.Context, q queryer, id int64) (raw, error) {
	r, err := scanRaw(q.QueryRowContext(ctx, `SELECT `+s.recordColumns+rawFrom+` WHERE r.id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return r, ErrNotFound
	}
	return r, err
}

func (s *Store) saveFieldChanges(ctx context.Context, tx *sql.Tx, userID int64, r raw, action string, changes []Change) (searchEntry, error) {
	data, err := json.Marshal(r.fields)
	if err != nil {
		return searchEntry{}, err
	}
	r.updatedAt = now()
	res, err := tx.ExecContext(ctx, `UPDATE record SET fields=?,version=version+1,updated_at=?,updated_by=?
		WHERE id=? AND version=? AND (deleted_at IS NOT NULL)=?`, string(data), r.updatedAt, userID, r.id, r.version, r.deletedAt.Valid)
	if err != nil {
		return searchEntry{}, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return searchEntry{}, err
	}
	if n != 1 {
		return searchEntry{}, ErrConflict
	}
	if err = addHistory(ctx, tx, &r.id, userID, action, changes); err != nil {
		return searchEntry{}, err
	}
	return s.indexRecord(ctx, tx, r.id, r.meta(), r.fields)
}

// view converts a stored record to its API form. Archived field values are kept in
// storage but never exposed; secret and billing field values only appear when full is set.
func (s *Store) view(r raw, full bool) Record {
	rec := Record{
		ID: r.id, GroupID: r.groupID, Prefix: r.prefix, Username: r.username,
		HasPassword: r.password != "", HasTOTP: r.totp != "",
		Fields: map[string]any{}, Version: r.version, LoginStatus: r.loginStatus, LoggedIn: r.loggedIn, Refunded: r.refunded,
		Schedulable: r.schedulable.Bool, SchedulableKnown: r.schedulable.Valid,
		CreatedBy: r.createdBy.String, CreatedAt: r.createdAt,
		UpdatedBy: r.updatedBy.String, UpdatedAt: r.updatedAt,
	}
	if r.deletedAt.Valid {
		d := r.deletedAt.String
		rec.DeletedAt = &d
	}
	if full {
		p, t := r.password, r.totp
		rec.Password, rec.TOTPSecret = &p, &t
	}
	for _, f := range s.fields.all() {
		if f.Archived {
			continue
		}
		k := strconv.FormatInt(f.ID, 10)
		v := profitFieldValue(f.Role, r.fields[k])
		if v == nil {
			continue
		}
		if isOfficialAPIField(f) {
			key, _ := v.(string)
			rec.HasAPIKey = strings.TrimSpace(key) != ""
		}
		if !full && (f.Type == FieldSecret || IsBillingRole(f.Role)) {
			continue
		}
		rec.Fields[k] = v
	}
	return rec
}

// Missing financial fields have the same meaning on old records and new records.
func profitFieldValue(role string, v any) any {
	if v == nil || v == "" {
		if role == "api_profit" {
			return float64(0)
		}
		if isSettlementRole(role) {
			return "否"
		}
	}
	return v
}

var dateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// normalizeFields validates input values against the field definitions and merges in
// archived values from prev, which the client never sees and so cannot resend.
func (s *Store) normalizeFields(in map[string]any, prev map[string]any) (map[string]any, error) {
	out := map[string]any{}
	for k, v := range prev {
		id, _ := strconv.ParseInt(k, 10, 64)
		if f, ok := s.fields.get(id); ok && f.Archived {
			out[k] = v
		}
	}
	for k, v := range in {
		id, err := strconv.ParseInt(k, 10, 64)
		if err != nil {
			return nil, invalid("未知字段 %q", k)
		}
		f, ok := s.fields.get(id)
		if !ok {
			return nil, invalid("未知字段 %q", k)
		}
		if f.Archived {
			continue
		}
		if v == nil {
			continue
		}
		switch f.Type {
		case FieldNumber:
			var n float64
			switch x := v.(type) {
			case float64:
				n = x
			case string:
				x = strings.TrimSpace(x)
				if x == "" {
					continue
				}
				p, err := strconv.ParseFloat(x, 64)
				if err != nil {
					return nil, invalid("字段「%s」必须是数字", f.Name)
				}
				n = p
			default:
				return nil, invalid("字段「%s」必须是数字", f.Name)
			}
			if math.IsNaN(n) || math.IsInf(n, 0) {
				return nil, invalid("字段「%s」必须是有限数字", f.Name)
			}
			out[k] = n
		default:
			str, ok := v.(string)
			if !ok && f.Role == billingChargedRole && f.Type == FieldText {
				// Numeric payloads from before the billing amount became text remain valid.
				if n, numeric := v.(float64); numeric && !math.IsNaN(n) && !math.IsInf(n, 0) {
					str, ok = valueString(n), true
				}
			}
			if !ok {
				return nil, invalid("字段「%s」必须是文本", f.Name)
			}
			if f.Type != FieldTextarea && f.Role != OutlookPasswordRole && f.Role != RawInfoRole {
				str = strings.TrimSpace(str)
			}
			if str == "" {
				continue
			}
			switch f.Role {
			case billingCardLast4Role:
				if !billingLast4.MatchString(str) {
					return nil, invalid("字段「%s」必须是 4 位数字", f.Name)
				}
			case billingCardExpiryRole:
				var valid bool
				if str, valid = billingExpiry(str); !valid {
					return nil, invalid("字段「%s」必须是有效年月（YYYY-MM 或 MM/YY）", f.Name)
				}
			}
			if f.Type == FieldDate {
				if _, err := time.Parse("2006-01-02", str); err != nil || !dateRe.MatchString(str) {
					return nil, invalid("字段「%s」必须是 YYYY-MM-DD 格式的日期", f.Name)
				}
			}
			if f.Type == FieldSelect && prev[k] != str && !contains(f.Options, str) {
				return nil, invalid("字段「%s」的值不在选项中", f.Name)
			}
			out[k] = str
		}
	}
	for _, f := range s.fields.all() {
		if f.Role == "key_refreshed" && !f.Archived {
			key := strconv.FormatInt(f.ID, 10)
			if out[key] == nil || out[key] == "" {
				out[key] = "否"
			}
		}
	}

	return out, nil
}

func contains(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

func valueString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	default:
		b, _ := json.Marshal(x)
		return string(b)
	}
}

// searchMeta is the filter/sort copy kept in record_search.
type searchMeta struct {
	groupID              int64
	creatorID            int64
	deleted              bool
	createdAt, updatedAt string
	prefix, username     string
	groupName            string
}

// indexRecord rewrites the search rows for one record and returns the matching cache
// entry, which the caller applies with s.search.put once its transaction commits.
func (s *Store) indexRecord(ctx context.Context, q queryer, id int64, m searchMeta, fields map[string]any) (searchEntry, error) {
	values := []string{displayUsername(m.prefix, m.username), m.groupName}
	if m.deleted {
		values = append(values, deletedGroupName)
	}
	for _, f := range s.fields.all() {
		if f.Archived || f.Type == FieldSecret || IsBillingRole(f.Role) {
			continue
		}
		if v, ok := fields[strconv.FormatInt(f.ID, 10)]; ok {
			values = append(values, valueString(v))
		}
	}
	tok, txt := searchTokens(values)
	var old string
	switch err := q.QueryRowContext(ctx, `SELECT txt FROM record_search WHERE id = ?`, id).Scan(&old); {
	case err == nil:
		if old != txt {
			if _, err := q.ExecContext(ctx, `INSERT INTO record_fts (record_fts, rowid, tok) VALUES ('delete', ?, ?)`, id, tokensFromText(old)); err != nil {
				return searchEntry{}, err
			}
		}
	case errors.Is(err, sql.ErrNoRows):
		old = "\x00" // force insert
	default:
		return searchEntry{}, err
	}
	if old != txt {
		if _, err := q.ExecContext(ctx, `INSERT INTO record_fts (rowid, tok) VALUES (?, ?)`, id, tok); err != nil {
			return searchEntry{}, err
		}
	}
	_, err := q.ExecContext(ctx, `INSERT INTO record_search (id, group_id, deleted, created_at, updated_at, username, txt)
		VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET group_id = excluded.group_id, deleted = excluded.deleted,
		created_at = excluded.created_at, updated_at = excluded.updated_at, username = excluded.username, txt = excluded.txt`,
		id, m.groupID, m.deleted, m.createdAt, m.updatedAt, m.username, txt)
	return searchEntry{groupID: m.groupID, creatorID: m.creatorID, deleted: m.deleted, createdAt: m.createdAt, updatedAt: m.updatedAt,
		userKey: strings.ToLower(m.username), txt: txt}, err
}

// reindexWhere re-indexes the matching records and returns the cache updates to apply
// after commit.
func (s *Store) reindexWhere(ctx context.Context, q queryer, where string, args ...any) (map[int64]searchEntry, error) {
	rows, err := q.QueryContext(ctx, `SELECT `+s.recordColumns+rawFrom+` WHERE `+where, args...)
	if err != nil {
		return nil, err
	}
	var items []raw
	for rows.Next() {
		r, err := scanRaw(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		items = append(items, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	updates := make(map[int64]searchEntry, len(items))
	for _, r := range items {
		e, err := s.indexRecord(ctx, q, r.id, r.meta(), r.fields)
		if err != nil {
			return nil, err
		}
		updates[r.id] = e
	}
	return updates, nil
}

func (r raw) meta() searchMeta {
	return searchMeta{groupID: r.groupID, creatorID: r.creatorID.Int64, deleted: r.deletedAt.Valid, createdAt: r.createdAt, updatedAt: r.updatedAt,
		prefix: r.prefix, username: r.username, groupName: r.groupName}
}

func displayUsername(prefix, username string) string {
	if prefix == "" {
		return username
	}
	if username == "" {
		return prefix
	}
	return prefix + "：" + username
}

func groupName(ctx context.Context, q queryer, id int64) (string, error) {
	var n string
	err := q.QueryRowContext(ctx, `SELECT name FROM grp WHERE id = ?`, id).Scan(&n)
	if errors.Is(err, sql.ErrNoRows) {
		return "", invalid("分组不存在")
	}
	return n, err
}

func (s *Store) recordGroupForSave(ctx context.Context, tx *sql.Tx, groupID int64, fields map[string]any, live bool) (int64, string, error) {
	name, err := groupName(ctx, tx, groupID)
	if err != nil || !live || name == soldGroupName {
		return groupID, name, err
	}
	for _, f := range s.fields.all() {
		if !f.Archived && f.Role == "sale" && f.Type == FieldNumber {
			if _, filled := fields[strconv.FormatInt(f.ID, 10)].(float64); filled {
				// A zero amount is a sale too. Empty values are omitted by normalizeFields.
				id, err := soldGroupID(ctx, tx)
				return id, soldGroupName, err
			}
			break
		}
	}
	return groupID, name, nil
}

// diff lists the differences between two record states (zero raw = nothing before).
func (s *Store) diff(old, nw raw) []Change {
	ch := []Change{}
	add := func(field, label string, o, n any, secret bool) {
		if valueString(o) != valueString(n) {
			ch = append(ch, Change{Field: field, Label: label, Old: o, New: n, Secret: secret})
		}
	}
	add("prefix", "用户名前缀", old.prefix, nw.prefix, false)
	add("username", "用户名", old.username, nw.username, false)
	add("password", "密码", old.password, nw.password, true)
	add("totp_secret", "2FA 密钥", old.totp, nw.totp, true)
	add("group", "分组", old.groupName, nw.groupName, false)
	for _, f := range s.fields.all() {
		k := strconv.FormatInt(f.ID, 10)
		o, n := old.fields[k], nw.fields[k]
		if old.id != 0 {
			o, n = profitFieldValue(f.Role, o), profitFieldValue(f.Role, n)
		}
		add(k, f.Name, o, n, f.Type == FieldSecret)
	}
	return ch
}

func addHistory(ctx context.Context, q queryer, recordID *int64, userID int64, action string, changes []Change) error {
	if changes == nil {
		changes = []Change{}
	}
	b, err := json.Marshal(changes)
	if err != nil {
		return err
	}
	_, err = q.ExecContext(ctx, `INSERT INTO history (id, record_id, user_id, action, changes, at) VALUES (-desk_id(), ?, ?, ?, ?, ?)`,
		recordID, userID, action, string(b), now())
	return err
}

// The default is stored by the schema. Only write a separate prefix when it changes;
// this also lets tests continue writing to pre-prefix migration snapshots.
func writeRecordPrefix(ctx context.Context, tx *sql.Tx, id int64, old, new string) error {
	if old == new {
		return nil
	}
	_, err := tx.ExecContext(ctx, `UPDATE record SET prefix = ? WHERE id = ?`, new, id)
	return err
}

// CreateRecord inserts a record and its history entry.
func (s *Store) CreateRecord(ctx context.Context, userID int64, in RecordInput) (Record, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.beginDesktopWrite(ctx)
	if err != nil {
		return Record{}, err
	}
	defer tx.Rollback()
	r, entry, err := s.insertRecord(ctx, tx, userID, in)
	if err != nil {
		return Record{}, err
	}
	if err := commitDesktopWrite(ctx, tx); err != nil {
		return Record{}, err
	}
	s.search.put(map[int64]searchEntry{r.id: entry})
	return s.view(r, true), nil
}

// insertRecord writes a new record, its history and its search index in the caller's transaction.
func (s *Store) insertRecord(ctx context.Context, tx *sql.Tx, userID int64, in RecordInput) (raw, searchEntry, error) {
	fields, err := s.normalizeFields(in.Fields, nil)
	if err != nil {
		return raw{}, searchEntry{}, err
	}
	if err := s.verifyAPITest(in.APITest, userID, 0, fields); err != nil {
		return raw{}, searchEntry{}, err
	}
	username := strings.TrimSpace(in.Username)
	if !in.AllowDuplicateEmail {
		if err := checkDuplicateEmail(ctx, tx, username, 0); err != nil {
			return raw{}, searchEntry{}, err
		}
	}
	ts := now()
	deletedAt := recordDeletionTime(sql.NullString{}, in.Deleted, ts)
	groupID, gname, err := s.recordGroupForSave(ctx, tx, in.GroupID, fields, !deletedAt.Valid)
	if err != nil {
		return raw{}, searchEntry{}, err
	}
	fj, err := json.Marshal(fields)
	if err != nil {
		return raw{}, searchEntry{}, err
	}
	nw := raw{groupName: gname, username: username, password: in.Password, totp: strings.TrimSpace(in.TOTPSecret), fields: fields}
	if in.Prefix != nil {
		nw.prefix = strings.TrimSpace(*in.Prefix)
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO record (id, group_id, username, password, totp_secret, fields, created_by, created_at, updated_by, updated_at, deleted_at)
		VALUES (desk_id(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, groupID, nw.username, nw.password, nw.totp, string(fj), userID, ts, userID, ts, deletedAt)
	if err != nil {
		return raw{}, searchEntry{}, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return raw{}, searchEntry{}, err
	}
	if err := writeRecordPrefix(ctx, tx, id, "", nw.prefix); err != nil {
		return raw{}, searchEntry{}, err
	}
	if err := setManualLoginStatus(ctx, tx, id, in.ManualLoginStatus); err != nil {
		return raw{}, searchEntry{}, err
	}
	if in.APITest != nil {
		if err := writeAPITest(ctx, tx, id, in.APITest.APITestResult); err != nil {
			return raw{}, searchEntry{}, err
		}
	}
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return raw{}, searchEntry{}, err
	}
	changes := loginStatusHistory(s.diff(raw{}, nw), "unverified", r.loginStatus)
	if err := addHistory(ctx, tx, &id, userID, "create", changes); err != nil {
		return raw{}, searchEntry{}, err
	}
	entry, err := s.indexRecord(ctx, tx, id, r.meta(), r.fields)
	return r, entry, err
}

// UpdateRecord saves a new state if version matches the stored one (or force is set).
// On a mismatch it returns *ConflictError carrying the current record.
func (s *Store) UpdateRecord(ctx context.Context, userID, id, version int64, in RecordInput, force bool) (Record, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.beginDesktopWrite(ctx)
	if err != nil {
		return Record{}, err
	}
	defer tx.Rollback()
	old, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, err
	}
	if old.version != version && !force {
		return Record{}, &ConflictError{Current: s.view(old, true)}
	}
	fields, err := s.normalizeFields(in.Fields, old.fields)
	if err != nil {
		return Record{}, err
	}
	if err := s.verifyAPITest(in.APITest, userID, id, fields); err != nil {
		return Record{}, err
	}
	username := strings.TrimSpace(in.Username)
	if !in.AllowDuplicateEmail && !strings.EqualFold(strings.TrimSpace(old.username), username) {
		if err := checkDuplicateEmail(ctx, tx, username, id); err != nil {
			return Record{}, err
		}
	}
	ts := now()
	deletedAt := recordDeletionTime(old.deletedAt, in.Deleted, ts)
	groupID, gname, err := s.recordGroupForSave(ctx, tx, in.GroupID, fields, !deletedAt.Valid)
	if err != nil {
		return Record{}, err
	}
	nw := raw{groupName: gname, prefix: old.prefix, username: username, password: in.Password, totp: strings.TrimSpace(in.TOTPSecret), fields: fields}
	if in.Prefix != nil {
		nw.prefix = strings.TrimSpace(*in.Prefix)
	}
	changes := s.diff(old, nw)
	changed := len(changes) > 0 || old.deletedAt != deletedAt || (in.ManualLoginStatus != nil && *in.ManualLoginStatus != old.loginStatus)
	if changed {
		fj, err := json.Marshal(fields)
		if err != nil {
			return Record{}, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE record SET group_id = ?, username = ?, password = ?, totp_secret = ?, fields = ?, deleted_at = ?,
			version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
			groupID, nw.username, nw.password, nw.totp, string(fj), deletedAt, userID, ts, id); err != nil {
			return Record{}, err
		}
		if err := writeRecordPrefix(ctx, tx, id, old.prefix, nw.prefix); err != nil {
			return Record{}, err
		}
	}
	if err := setManualLoginStatus(ctx, tx, id, in.ManualLoginStatus); err != nil {
		return Record{}, err
	}
	if in.APITest != nil {
		if err := writeAPITest(ctx, tx, id, in.APITest.APITestResult); err != nil {
			return Record{}, err
		}
	}
	if !changed {
		return s.view(old, true), commitDesktopWrite(ctx, tx)
	}
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, err
	}
	changes = loginStatusHistory(changes, old.loginStatus, r.loginStatus)
	if old.schedulable != r.schedulable {
		changes = append(changes, schedulingChange(old.schedulable, r.schedulable))
	}
	if err := addHistory(ctx, tx, &id, userID, recordGroupAction(old.deletedAt, deletedAt), changes); err != nil {
		return Record{}, err
	}
	entry, err := s.indexRecord(ctx, tx, id, r.meta(), r.fields)
	if err != nil {
		return Record{}, err
	}
	if err := commitDesktopWrite(ctx, tx); err != nil {
		return Record{}, err
	}
	s.search.put(map[int64]searchEntry{id: entry})
	return s.view(r, true), nil
}

// AppendSettledPrefix marks the username prefix and sets the bound key refresh
// field together. Retrying an applied mark leaves its version and history intact.
func (s *Store) AppendSettledPrefix(ctx context.Context, userID, id int64) (Record, bool, error) {
	const marker = "已结算"
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Record{}, false, err
	}
	defer tx.Rollback()
	old, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, false, err
	}
	prefix, fieldsJSON := old.prefix, old.fieldsJSON
	var changes []Change
	if !strings.Contains(prefix, marker) {
		prefix += marker
		changes = append(changes, Change{Field: "prefix", Label: "用户名前缀", Old: old.prefix, New: prefix})
	}
	for _, f := range s.fields.all() {
		if f.Role != "key_refreshed" || f.Archived || f.Type != FieldSelect || !contains(f.Options, "是") {
			continue
		}
		key := strconv.FormatInt(f.ID, 10)
		previous := old.fields[key]
		if previous == "是" {
			break
		}
		if old.fields == nil {
			old.fields = make(map[string]any)
		}
		old.fields[key] = "是"
		data, err := json.Marshal(old.fields)
		if err != nil {
			return Record{}, false, err
		}
		fieldsJSON = string(data)
		changes = append(changes, Change{Field: key, Label: f.Name, Old: previous, New: "是"})
		break
	}
	if len(changes) == 0 {
		return s.view(old, true), false, nil
	}
	if _, err := tx.ExecContext(ctx, `UPDATE record SET prefix = ?, fields = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
		prefix, fieldsJSON, userID, now(), id); err != nil {
		return Record{}, false, err
	}
	return s.commitRecordChange(ctx, tx, userID, id, true, changes...)
}

func (s *Store) SetRecordLoggedIn(ctx context.Context, userID, id, version int64, loggedIn bool) (Record, bool, error) {
	return s.setRecordFlag(ctx, userID, id, version, "logged_in", loggedIn)
}

func (s *Store) SetRecordRefunded(ctx context.Context, userID, id, version int64, refunded bool) (Record, bool, error) {
	return s.setRecordFlag(ctx, userID, id, version, "refunded", refunded)
}

// Only the fixed column names supplied by the two setters enter the query.
// Retrying an applied choice leaves the version and history intact.
func (s *Store) setRecordFlag(ctx context.Context, userID, id, version int64, column string, value bool) (Record, bool, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Record{}, false, err
	}
	defer tx.Rollback()
	old, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, false, err
	}
	previous, label := old.loggedIn, "已登录"
	if column == "refunded" {
		previous, label = old.refunded, "已退款"
	}
	if previous == value {
		return s.view(old, false), false, nil
	}
	if old.version != version {
		return Record{}, false, ErrConflict
	}
	if _, err := tx.ExecContext(ctx, `UPDATE record SET `+column+` = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
		value, userID, now(), id); err != nil {
		return Record{}, false, err
	}
	return s.commitRecordChange(ctx, tx, userID, id, false, Change{Field: column, Label: label, Old: previous, New: value})
}

func (s *Store) commitRecordChange(ctx context.Context, tx *sql.Tx, userID, id int64, full bool, changes ...Change) (Record, bool, error) {
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, false, err
	}
	if err := addHistory(ctx, tx, &id, userID, "update", changes); err != nil {
		return Record{}, false, err
	}
	entry, err := s.indexRecord(ctx, tx, id, r.meta(), r.fields)
	if err != nil {
		return Record{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return Record{}, false, err
	}
	s.search.put(map[int64]searchEntry{id: entry})
	return s.view(r, full), true, nil
}

func recordDeletionTime(old sql.NullString, deleted *bool, ts string) sql.NullString {
	if deleted == nil || old.Valid == *deleted {
		return old
	}
	if *deleted {
		return sql.NullString{String: ts, Valid: true}
	}
	return sql.NullString{}
}

func recordGroupAction(old, next sql.NullString) string {
	if old.Valid == next.Valid {
		return "update"
	}
	if next.Valid {
		return "delete"
	}
	return "restore"
}

// MaxMove caps how many records one MoveRecords call may touch.
const MaxMove = 500

type RecordMoveInput struct {
	IDs     []int64 `json:"ids"`
	GroupID int64   `json:"group_id"`
	Deleted *bool   `json:"deleted,omitempty"`
}

// MoveRecords applies a destination to the selected records in one transaction.
// With Deleted set and no GroupID, each record keeps its original group.
func (s *Store) MoveRecords(ctx context.Context, userID int64, in RecordMoveInput) ([]int64, error) {
	if len(in.IDs) == 0 {
		return []int64{}, nil
	}
	if len(in.IDs) > MaxMove {
		return nil, invalid("一次最多移动 %d 条记录", MaxMove)
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	moved, updates, err := s.moveRecords(ctx, tx, userID, in)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.search.put(updates)
	return moved, nil
}

func (s *Store) moveRecords(ctx context.Context, tx *sql.Tx, userID int64, in RecordMoveInput) ([]int64, map[int64]searchEntry, error) {
	var destinationName string
	if in.GroupID != 0 || in.Deleted == nil {
		name, err := groupName(ctx, tx, in.GroupID)
		if err != nil {
			return nil, nil, err
		}
		destinationName = name
	}
	moved := []int64{}
	updates := map[int64]searchEntry{}
	ts := now()
	for _, id := range in.IDs {
		if _, done := updates[id]; done {
			continue // duplicate id in the request
		}
		old, err := s.getRaw(ctx, tx, id)
		if err != nil {
			return nil, nil, err
		}
		groupID := old.groupID
		if in.GroupID != 0 {
			groupID = in.GroupID
		}
		deletedAt := recordDeletionTime(old.deletedAt, in.Deleted, ts)
		if old.groupID == groupID && old.deletedAt == deletedAt {
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE record SET group_id = ?, deleted_at = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
			groupID, deletedAt, userID, ts, id); err != nil {
			return nil, nil, err
		}
		var changes []Change
		if groupID != old.groupID {
			changes = append(changes, Change{Field: "group", Label: "分组", Old: old.groupName, New: destinationName})
		}
		if err := addHistory(ctx, tx, &id, userID, recordGroupAction(old.deletedAt, deletedAt), changes); err != nil {
			return nil, nil, err
		}
		r, err := s.getRaw(ctx, tx, id)
		if err != nil {
			return nil, nil, err
		}
		if updates[id], err = s.indexRecord(ctx, tx, id, r.meta(), r.fields); err != nil {
			return nil, nil, err
		}
		moved = append(moved, id)
	}
	return moved, updates, nil
}

func (s *Store) setDeleted(ctx context.Context, userID, id int64, del bool) (Record, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Record{}, err
	}
	defer tx.Rollback()
	old, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, err
	}
	if old.deletedAt.Valid == del {
		return s.view(old, true), nil
	}
	ts := now()
	var delAt any
	action := "restore"
	if del {
		delAt, action = ts, "delete"
	}
	if _, err := tx.ExecContext(ctx, `UPDATE record SET deleted_at = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?`,
		delAt, userID, ts, id); err != nil {
		return Record{}, err
	}
	if err := addHistory(ctx, tx, &id, userID, action, nil); err != nil {
		return Record{}, err
	}
	r, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return Record{}, err
	}
	entry, err := s.indexRecord(ctx, tx, id, r.meta(), r.fields)
	if err != nil {
		return Record{}, err
	}
	if err := tx.Commit(); err != nil {
		return Record{}, err
	}
	s.search.put(map[int64]searchEntry{id: entry})
	return s.view(r, true), nil
}

// DeleteRecord soft-deletes a record.
func (s *Store) DeleteRecord(ctx context.Context, userID, id int64) error {
	_, err := s.setDeleted(ctx, userID, id, true)
	return err
}

// RestoreRecord undoes a soft delete.
func (s *Store) RestoreRecord(ctx context.Context, userID, id int64) (Record, error) {
	return s.setDeleted(ctx, userID, id, false)
}

// GetRecord loads one record; full includes secret values.
func (s *Store) GetRecord(ctx context.Context, id int64, full bool) (Record, error) {
	r, err := s.getRaw(ctx, s.db, id)
	if err != nil {
		return Record{}, err
	}
	recs := []Record{s.view(r, full)}
	if err := s.applyTotpInvalid(ctx, recs); err != nil {
		return Record{}, err
	}
	return recs[0], nil
}

// ListQuery selects a page of records.
type ListQuery struct {
	Filters        map[string]string
	GroupID        int64
	CreatorID      int64 // 0 = all recorders; otherwise the account that created the record
	Q              string
	Deleted        bool
	IncludeDeleted bool // Include the trash in a keyword search across all groups.
	Sort           string
	Desc           bool
	Offset         int
	Limit          int
}

func (lq ListQuery) includesDeletedMatches() bool {
	return lq.IncludeDeleted && !lq.Deleted && lq.GroupID == 0 && strings.TrimSpace(lq.Q) != ""
}

// ListRecords returns one page of records (without secrets) and the total match count.
func (s *Store) ListRecords(ctx context.Context, lq ListQuery) (int64, []Record, error) {
	dir := "ASC"
	if lq.Desc {
		dir = "DESC"
	}
	// Built-in columns can use the search cache; other sorts use an SQL expression.
	var sortCol string
	var sortExpr string
	switch {
	case lq.Sort == "" || lq.Sort == "updated_at":
		sortCol = "updated_at"
	case lq.Sort == "created_at":
		sortCol = "created_at"
	case lq.Sort == "username":
		sortCol = "username"
	case lq.Sort == "actions" || (lq.Sort == "group" && lq.Deleted):
		sortCol = "id" // Each row shows the same actions and, in the deleted group, the same name.
	case lq.Sort == "group" && lq.includesDeletedMatches():
		sortExpr = `(CASE WHEN r.deleted_at IS NOT NULL THEN '已删除' ELSE (SELECT name FROM grp WHERE id = r.group_id) END) COLLATE NOCASE`
	case lq.Sort == "group":
		sortExpr = `(SELECT name FROM grp WHERE id = r.group_id) COLLATE NOCASE`
	case lq.Sort == "created_by":
		sortExpr = `(SELECT username FROM users WHERE id = r.created_by) COLLATE NOCASE`
	case lq.Sort == "login_status":
		sortExpr = `CASE r.login_status WHEN 'rejected' THEN 0 WHEN 'success' THEN 2 ELSE 1 END`
	case lq.Sort == "logged_in":
		sortExpr = "r.logged_in"
	case lq.Sort == "refunded":
		sortExpr = "r.refunded"
	case lq.Sort == "schedulable":
		sortExpr = "r.schedulable"
	case lq.Sort == "has_api_key":
		sortExpr = "FALSE"
		for _, f := range s.fields.all() {
			if isOfficialAPIField(f) {
				path := fmt.Sprintf(`'$."%d"'`, f.ID)
				sortExpr = fmt.Sprintf(`coalesce(json_type(r.fields, %[1]s) = 'text' AND trim(json_extract(r.fields, %[1]s)) <> '', 0)`, path)
				break
			}
		}
	case lq.Sort == "account_profit" || lq.Sort == "profit" || strings.HasPrefix(lq.Sort, "profit:"):
		var sale, cost int64
		if strings.HasPrefix(lq.Sort, "profit:") {
			parts := strings.Split(lq.Sort, ":")
			if len(parts) != 3 {
				return 0, nil, invalid("盈利排序字段无效")
			}
			sale, _ = strconv.ParseInt(parts[1], 10, 64)
			cost, _ = strconv.ParseInt(parts[2], 10, 64)
			if sale <= 0 || cost <= 0 {
				return 0, nil, invalid("盈利排序字段无效")
			}
		}
		account, api, err := s.profitExpressions(sale, cost)
		if err != nil {
			return 0, nil, err
		}
		sortExpr = account
		if lq.Sort != "account_profit" {
			sortExpr = totalProfitExpression(account, api)
		}
	case strings.HasPrefix(lq.Sort, "field:"):
		id, err := strconv.ParseInt(strings.TrimPrefix(lq.Sort, "field:"), 10, 64)
		if err != nil {
			return 0, nil, invalid("排序字段无效")
		}
		f, ok := s.fields.get(id)
		if !ok || f.Archived || IsBillingRole(f.Role) || (f.Type != FieldNumber && f.Type != FieldDate && f.Type != FieldText && f.Type != FieldSelect) {
			return 0, nil, invalid("排序字段无效")
		}
		sortExpr = fmt.Sprintf(`json_extract(r.fields, '$."%d"')`, id)
		if f.Role == "api_profit" {
			sortExpr = "coalesce(round(" + sortExpr + ", 1), 0)"
		} else if f.Role == "key_refreshed" || isSettlementRole(f.Role) {
			sortExpr = "coalesce(nullif(" + sortExpr + ", ''), '否')"
		}
		if f.Type == FieldText || f.Type == FieldSelect {
			sortExpr += " COLLATE NOCASE"
		}
	default:
		return 0, nil, invalid("排序方式无效")
	}
	orderBy := func(alias string) string {
		if sortExpr != "" {
			return fmt.Sprintf("(%s IS NULL), %s %s, r.id %s", sortExpr, sortExpr, dir, dir)
		}
		if sortCol == "id" {
			return alias + ".id " + dir
		}
		col := alias + "." + sortCol
		if sortCol == "username" {
			col += " COLLATE NOCASE"
		}
		return fmt.Sprintf("%s %s, %s.id %s", col, dir, alias, dir)
	}
	if lq.Limit <= 0 {
		lq.Limit = 50
	}
	if lq.Limit > 200 {
		lq.Limit = 200
	}
	if lq.Offset < 0 {
		lq.Offset = 0
	}

	var total int64
	var page []int64
	if strings.TrimSpace(lq.Q) != "" {
		ids, err := s.searchIDs(ctx, lq, sortCol, orderBy, sortExpr != "")
		if err != nil {
			return 0, nil, err
		}
		total = int64(len(ids))
		if lq.Offset < len(ids) {
			page = ids[lq.Offset:min(len(ids), lq.Offset+lq.Limit)]
		}
	} else {
		where := " WHERE r.deleted_at IS NULL"
		if lq.Deleted {
			where = " WHERE r.deleted_at IS NOT NULL"
		}
		var args []any
		if lq.GroupID > 0 {
			where += " AND r.group_id = ?"
			args = append(args, lq.GroupID)
		}
		if lq.CreatorID > 0 {
			where += " AND r.created_by = ?"
			args = append(args, lq.CreatorID)
		}
		filterSQL, filterArgs, err := s.recordFilterSQL(lq)
		if err != nil {
			return 0, nil, err
		}
		where += filterSQL
		args = append(args, filterArgs...)
		if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM record r`+where, args...).Scan(&total); err != nil {
			return 0, nil, err
		}
		if lq.Offset >= int(total) {
			return total, []Record{}, nil
		}
		// Built-in sort columns are NOT NULL and indexed with deleted_at (and group_id),
		// so OFFSET skips cheap index entries rather than full rows.
		rows, err := s.db.QueryContext(ctx, `SELECT r.id FROM record r`+where+` ORDER BY `+orderBy("r")+` LIMIT ? OFFSET ?`,
			append(args, lq.Limit, lq.Offset)...)
		if err != nil {
			return 0, nil, err
		}
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return 0, nil, err
			}
			page = append(page, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return 0, nil, err
		}
	}
	items, err := s.loadOrdered(ctx, page)
	return total, items, err
}

// Zero IDs select the configured roles. Older clients can supply explicit sale and cost IDs.
func (s *Store) profitExpressions(saleID, costID int64) (account, api string, err error) {
	auto := saleID == 0 && costID == 0
	if !auto {
		for _, id := range []int64{saleID, costID} {
			f, ok := s.fields.get(id)
			if !ok || f.Archived || f.Type != FieldNumber {
				return "", "", invalid("统计字段无效")
			}
		}
	}
	api = "0"
	for _, f := range s.fields.all() {
		if f.Archived || f.Type != FieldNumber {
			continue
		}
		switch f.Role {
		case "sale":
			if auto {
				saleID = f.ID
			}
		case "cost":
			if auto {
				costID = f.ID
			}
		case "api_profit":
			api = fmt.Sprintf(`coalesce(round(json_extract(r.fields, '$."%d"'), 1), 0)`, f.ID)
		}
	}
	if saleID == 0 {
		return "NULL", api, nil
	}
	sale := fmt.Sprintf(`json_extract(r.fields, '$."%d"')`, saleID)
	cost := fmt.Sprintf(`coalesce(json_extract(r.fields, '$."%d"'), 0)`, costID)
	diff := fmt.Sprintf("(%s - %s)", sale, cost)
	epsilon := fmt.Sprintf("(2.220446049250313e-16 * max(1, abs(%s), abs(%s)))", sale, cost)
	account = fmt.Sprintf("round(%s + CASE WHEN %s < 0 THEN -%s ELSE %s END, 1)", diff, diff, epsilon, epsilon)
	return account, api, nil
}

func totalProfitExpression(account, api string) string {
	// Without an account sale, only nonzero API profit constitutes an earning.
	return fmt.Sprintf("coalesce(round(%s + %s, 1), nullif(%s, 0))", account, api, api)
}

// ProfitShare totals the individually rounded 50/50 payouts for one buyer.
type ProfitShare struct {
	Buyer float64 `json:"buyer"`
	Other float64 `json:"other"`
}

// ProfitStats summarizes individually rounded profits and payouts.
type ProfitStats struct {
	Count         int64                  `json:"count"`
	Sum           float64                `json:"sum"`
	AccountSum    float64                `json:"account_sum"`
	APISum        float64                `json:"api_sum"`
	ByBuyer       map[string]float64     `json:"by_buyer"` // "" = missing buyer
	ByBuyerShares map[string]ProfitShare `json:"by_buyer_shares"`
}

// ProfitSum includes completed account sales and independent API earnings. Paging is ignored.
func (s *Store) ProfitSum(ctx context.Context, lq ListQuery, saleID, costID, buyerID int64) (ProfitStats, error) {
	st := ProfitStats{ByBuyer: map[string]float64{}, ByBuyerShares: map[string]ProfitShare{}}
	account, api, err := s.profitExpressions(saleID, costID)
	if err != nil {
		return st, err
	}
	buyer := "''"
	if buyerID != 0 {
		f, ok := s.fields.get(buyerID)
		if !ok || f.Archived || f.Type != FieldText {
			return st, invalid("统计字段无效")
		}
		buyer = fmt.Sprintf(`coalesce(json_extract(r.fields, '$."%d"'), '')`, buyerID)
	}
	sel := fmt.Sprintf(`SELECT %s AS buyer, %s AS account_profit, %s AS api_profit FROM record r`, buyer, account, api)
	var where string
	var args []any
	if strings.TrimSpace(lq.Q) != "" {
		ids, err := s.searchIDs(ctx, lq, "", nil, false)
		if err != nil {
			return st, err
		}
		b, _ := json.Marshal(ids)
		where = " WHERE r.id IN (SELECT value FROM json_each(?))"
		args = append(args, string(b))
	} else {
		where = " WHERE r.deleted_at IS NULL"
		if lq.Deleted {
			where = " WHERE r.deleted_at IS NOT NULL"
		}
		if lq.GroupID > 0 {
			where += " AND r.group_id = ?"
			args = append(args, lq.GroupID)
		}
		if lq.CreatorID > 0 {
			where += " AND r.created_by = ?"
			args = append(args, lq.CreatorID)
		}
	}
	filterSQL, filterArgs, err := s.recordFilterSQL(lq)
	if err != nil {
		return st, err
	}
	where += filterSQL
	args = append(args, filterArgs...)
	withTotal := `SELECT *, ` + totalProfitExpression("account_profit", "api_profit") + ` AS profit FROM (` + sel + where + `)`
	query := `SELECT buyer, count(*), sum(coalesce(account_profit, 0)), sum(api_profit), sum(profit),
		sum(round(profit / 2, 1)), sum(profit - round(profit / 2, 1))
		FROM (` + withTotal + `) WHERE profit IS NOT NULL GROUP BY buyer`
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return st, err
	}
	defer rows.Close()
	for rows.Next() {
		var b string
		var n int64
		var accountSum, apiSum, sum, mine, other float64
		if err := rows.Scan(&b, &n, &accountSum, &apiSum, &sum, &mine, &other); err != nil {
			return st, err
		}
		sum, mine, other = math.Round(sum*10)/10, math.Round(mine*10)/10, math.Round(other*10)/10
		if math.IsInf(sum, 0) || math.IsNaN(sum) || math.IsInf(mine, 0) || math.IsNaN(mine) || math.IsInf(other, 0) || math.IsNaN(other) {
			return st, invalid("统计金额超出范围")
		}
		st.Count += n
		st.Sum += sum
		st.AccountSum += accountSum
		st.APISum += apiSum
		st.ByBuyer[b] = sum
		st.ByBuyerShares[b] = ProfitShare{Buyer: mine, Other: other}
	}
	for _, total := range []*float64{&st.AccountSum, &st.APISum, &st.Sum} {
		*total = math.Round(*total*10) / 10
		if math.IsInf(*total, 0) || math.IsNaN(*total) {
			return st, invalid("统计金额超出范围")
		}
	}
	return st, rows.Err()
}

// searchIDs returns the ids of all records matching lq.Q (and the group/creator/deleted filter),
// sorted. FTS5 supplies the candidates; exact substring checks, filtering and built-in
// sorting run against the in-memory search cache. Other sorts are ordered in SQL.
func (s *Store) searchIDs(ctx context.Context, lq ListQuery, sortCol string, orderBy func(string) string, sqlSort bool) ([]int64, error) {
	expr, needles := searchQuery(lq.Q)
	if expr == "" {
		return nil, nil
	}
	var list sql.NullString
	if err := s.db.QueryRowContext(ctx, `SELECT group_concat(rowid) FROM record_fts WHERE record_fts MATCH ?`, expr).Scan(&list); err != nil {
		return nil, err
	}
	if !list.Valid || list.String == "" {
		return nil, nil
	}
	parts := strings.Split(list.String, ",")
	cands := make([]int64, 0, len(parts))
	for _, p := range parts {
		id, err := strconv.ParseInt(p, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("fts rowid %q: %w", p, err)
		}
		cands = append(cands, id)
	}
	filterSQL, filterArgs, err := s.recordFilterSQL(lq)
	if err != nil {
		return nil, err
	}
	if filterSQL != "" {
		b, _ := json.Marshal(cands)
		rows, err := s.db.QueryContext(ctx, `SELECT r.id FROM record r WHERE r.id IN (SELECT value FROM json_each(?))`+filterSQL, append([]any{string(b)}, filterArgs...)...)
		if err != nil {
			return nil, err
		}
		cands = nil
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, err
			}
			cands = append(cands, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	includeDeleted := lq.includesDeletedMatches()
	if !sqlSort {
		return s.search.filter(cands, needles, lq.GroupID, lq.CreatorID, lq.Deleted, includeDeleted, sortCol, lq.Desc), nil
	}
	ids := s.search.filter(cands, needles, lq.GroupID, lq.CreatorID, lq.Deleted, includeDeleted, "", false)
	if len(ids) == 0 {
		return nil, nil
	}
	b, _ := json.Marshal(ids)
	rows, err := s.db.QueryContext(ctx, `SELECT r.id FROM record r WHERE r.id IN (SELECT value FROM json_each(?)) ORDER BY `+orderBy("r"), string(b))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]int64, 0, len(ids))
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// loadOrdered fetches full rows for ids and returns their list views in the same order.
func (s *Store) loadOrdered(ctx context.Context, ids []int64) ([]Record, error) {
	items := make([]Record, 0, len(ids))
	if len(ids) == 0 {
		return items, nil
	}
	b, _ := json.Marshal(ids)
	rows, err := s.db.QueryContext(ctx, `SELECT `+s.recordColumns+rawFrom+` WHERE r.id IN (SELECT value FROM json_each(?))`, string(b))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := make(map[int64]Record, len(ids))
	for rows.Next() {
		r, err := scanRaw(rows)
		if err != nil {
			return nil, err
		}
		byID[r.id] = s.view(r, false)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		if rec, ok := byID[id]; ok {
			items = append(items, rec)
		}
	}
	if err := s.applyTotpInvalid(ctx, items); err != nil {
		return nil, err
	}
	return items, nil
}

// ExportRecords returns all records in the requested deletion scope, with secrets.
func (s *Store) ExportRecords(ctx context.Context, deleted bool) ([]Record, map[int64]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+s.recordColumns+rawFrom+` WHERE (r.deleted_at IS NOT NULL)=? ORDER BY g.sort, g.id, r.id`, deleted)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var out []Record
	groups := map[int64]string{}
	for rows.Next() {
		r, err := scanRaw(rows)
		if err != nil {
			return nil, nil, err
		}
		groups[r.groupID] = r.groupName
		if deleted {
			groups[r.groupID] = deletedGroupName
		}
		out = append(out, s.view(r, true))
	}
	return out, groups, rows.Err()
}

// LogExport records a CSV export in the history.
func (s *Store) LogExport(ctx context.Context, userID int64, count int) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	return addHistory(ctx, s.db, nil, userID, "export", []Change{{Field: "export", Label: "导出记录数", New: count}})
}

// History returns a record's audit trail, newest first.
func (s *Store) History(ctx context.Context, recordID int64) ([]HistoryEntry, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT h.id, h.record_id, h.action, coalesce(u.username, ''), h.at, h.changes
		FROM history h LEFT JOIN users u ON u.id = h.user_id WHERE h.record_id = ? ORDER BY h.id DESC`, recordID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []HistoryEntry{}
	for rows.Next() {
		var e HistoryEntry
		var rid sql.NullInt64
		var cj string
		if err := rows.Scan(&e.ID, &rid, &e.Action, &e.User, &e.At, &cj); err != nil {
			return nil, err
		}
		if rid.Valid {
			e.RecordID = &rid.Int64
		}
		if err := json.Unmarshal([]byte(cj), &e.Changes); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// recordFilterSQL uses stable roles and bound values for list and profit queries.
func (s *Store) recordFilterSQL(q ListQuery) (string, []any, error) {
	var clause string
	var args []any
	for _, spec := range []struct{ key, role, op, typ string }{
		{"subscription", "subscription", "=", FieldSelect},
		{"expiry_from", "expiry_date", ">=", FieldDate}, {"expiry_to", "expiry_date", "<=", FieldDate},
		{"cards_min", "reset_cards", ">=", FieldNumber}, {"cards_max", "reset_cards", "<=", FieldNumber},
		{"purchase_region", "purchase_region", "=", FieldText}, {"key_refreshed", "key_refreshed", "=", FieldSelect},
	} {
		value := q.Filters[spec.key]
		if value == "" {
			continue
		}
		var field *Field
		for _, f := range s.fields.all() {
			if f.Role == spec.role && !f.Archived && f.Type == spec.typ {
				copy := f
				field = &copy
				break
			}
		}
		if field == nil {
			clause += " AND 0"
			continue
		}
		expr := fmt.Sprintf(`json_extract(r.fields, '$."%d"')`, field.ID)
		var arg any = value
		if spec.typ == FieldDate {
			if _, err := time.Parse("2006-01-02", value); err != nil {
				return "", nil, invalid("日期筛选无效")
			}
			clause += " AND " + expr + " != ''"
		}
		if spec.typ == FieldNumber {
			n, err := strconv.Atoi(value)
			if err != nil || n < 0 {
				return "", nil, invalid("卡数必须为非负整数")
			}
			arg = n
			expr = "CAST(" + expr + " AS REAL)"
		}
		if spec.role == "key_refreshed" {
			expr = "coalesce(nullif(" + expr + ", ''), '否')"
		}
		clause += " AND " + expr + " " + spec.op + " ?"
		args = append(args, arg)
	}
	if q.Filters["expiry_from"] != "" && q.Filters["expiry_to"] != "" && q.Filters["expiry_from"] > q.Filters["expiry_to"] {
		return "", nil, invalid("到期开始日期不能晚于结束日期")
	}
	if q.Filters["cards_min"] != "" && q.Filters["cards_max"] != "" {
		a, _ := strconv.Atoi(q.Filters["cards_min"])
		b, _ := strconv.Atoi(q.Filters["cards_max"])
		if a > b {
			return "", nil, invalid("最少卡数不能大于最多卡数")
		}
	}
	return clause, args, nil
}
