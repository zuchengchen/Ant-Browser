// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

// Only these scalar columns cross the boundary. The server constructs all
// identifiers from this list. No caller-provided SQL or identity columns.
var desktopColumns = map[string]string{
	"users":           "id username totp_enabled disabled created_at must_change_pw",
	"grp":             "id name sort",
	"field_def":       "id name type options sort hidden archived",
	"meta":            "key value",
	"record":          "id group_id username password totp_secret fields version created_by created_at updated_by updated_at deleted_at login_status prefix logged_in refunded schedulable",
	"history":         "id record_id user_id action changes at",
	"record_draft":    "id user_id record_id base_version revision form import_text pending_import_notes updated_at deleted",
	"outlook_mailbox": "id email source_line record_id record_version used_at",
	"record_api_test": "record_id field_id status tested_at",
	"desktop_event":   "id user_id device at body",
}

type DesktopRow = map[string]any
type DesktopEdit struct {
	Kind string     `json:"kind"`
	ID   string     `json:"id"`
	UID  string     `json:"uid"`
	Base DesktopRow `json:"base"`
	Next DesktopRow `json:"next"`
}
type DesktopBatch struct {
	Cursor         DesktopCursor `json:"cursor"`
	Op             string        `json:"op"`
	Edits          []DesktopEdit `json:"edits"`
	AllowDuplicate bool          `json:"allow_duplicate,omitempty"`
	LoginResult    bool          `json:"login_result,omitempty"`
}
type DesktopConflict struct {
	DesktopEdit
	Remote DesktopRow `json:"remote"`
	Fields []string   `json:"fields"`
	Reason string     `json:"reason"`
}

func (e *DesktopConflict) Error() string { return "desktop_conflict" }

func DecodeRow(data []byte) (DesktopRow, error) {
	var row DesktopRow
	err := json.Unmarshal(data, &row)
	return row, err
}
func DesktopKey(row DesktopRow, kind string) string {
	cols := strings.Fields(desktopColumns[kind])
	if len(cols) == 0 || row == nil {
		return ""
	}
	switch x := row[cols[0]].(type) {
	case string:
		return x
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10)
		}
	case int64:
		return strconv.FormatInt(x, 10)
	}
	return ""
}
func DesktopHead(ctx context.Context, q queryer, kind, id string) (string, DesktopRow, error) {
	var uid, data string
	err := q.QueryRowContext(ctx, "SELECT uid,data FROM desktop_head WHERE kind=? AND id=?", kind, id).Scan(&uid, &data)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil, nil
	}
	if err != nil {
		return "", nil, err
	}
	row, err := DecodeRow([]byte(data))
	return uid, row, err
}

func desktopIgnore(kind, k string) bool {
	switch kind {
	case "record":
		return strings.Contains(" id updated_at updated_by created_at created_by version schedulable ", " "+k+" ")
	case "record_draft":
		return k == "updated_at" || k == "revision"
	case "outlook_mailbox":
		return k == "used_at" || k == "record_version"
	}
	return false
}
func DesktopEqual(kind string, a, b DesktopRow) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	for k, v := range a {
		if !desktopIgnore(kind, k) && !reflect.DeepEqual(v, b[k]) {
			if k != "fields" && k != "form" && k != "value" {
				return false
			}
			x, e := DecodeRow([]byte(fmt.Sprint(v)))
			y, f := DecodeRow([]byte(fmt.Sprint(b[k])))
			if e != nil || f != nil || !reflect.DeepEqual(x, y) {
				return false
			}
		}
	}
	return true
}

// Merge returns the remote row plus disjoint client edits. Unknown or
// overlapping differences are surfaced, never decided by wall clock.
func MergeDesktop(e DesktopEdit, remote DesktopRow, choices map[string]string) (DesktopRow, []string) {
	if choices["$"] == "remote" {
		return maps.Clone(remote), nil
	}
	if choices["$"] == "local" {
		return maps.Clone(e.Next), nil
	}
	if DesktopEqual(e.Kind, e.Next, remote) {
		return maps.Clone(remote), nil
	}
	if DesktopEqual(e.Kind, e.Base, remote) {
		return maps.Clone(e.Next), nil
	}
	if DesktopEqual(e.Kind, e.Base, e.Next) {
		return maps.Clone(remote), nil
	}
	if e.Next == nil || remote == nil || e.Base == nil || e.Kind == "outlook_mailbox" ||
		e.Kind == "record" && (e.Base["deleted_at"] != remote["deleted_at"] || e.Base["deleted_at"] != e.Next["deleted_at"]) ||
		e.Kind == "record_draft" && (e.Base["deleted"] != remote["deleted"] || e.Base["deleted"] != e.Next["deleted"]) {
		return maps.Clone(remote), []string{"$"}
	}
	var conflicts []string
	var merge func(string, DesktopRow, DesktopRow, DesktopRow) DesktopRow
	merge = func(prefix string, base, next, other DesktopRow) DesktopRow {
		out := maps.Clone(other)
		if out == nil {
			out = DesktopRow{}
		}
		keys := maps.Clone(next)
		if keys == nil {
			keys = DesktopRow{}
		}
		maps.Copy(keys, base)
		for k := range keys {
			if prefix == "" && desktopIgnore(e.Kind, k) {
				continue
			}
			x, y, z := base[k], next[k], other[k]
			if reflect.DeepEqual(x, y) || reflect.DeepEqual(y, z) {
				continue
			}
			path := prefix + k
			if path == "form.fields" || path == "value.field_roles" {
				a, ao := x.(DesktopRow)
				b, bo := y.(DesktopRow)
				c, co := z.(DesktopRow)
				if ao && bo && co {
					out[k] = merge(path+".", a, b, c)
					continue
				}
			}
			if prefix == "" && (k == "fields" || k == "value" || k == "form") {
				a, ea := DecodeRow([]byte(fmt.Sprint(x)))
				b, eb := DecodeRow([]byte(fmt.Sprint(y)))
				c, ec := DecodeRow([]byte(fmt.Sprint(z)))
				if ea == nil && eb == nil && ec == nil {
					r := merge(path+".", a, b, c)
					j, _ := json.Marshal(r)
					out[k] = string(j)
					continue
				}
			}
			if !reflect.DeepEqual(x, z) {
				switch choices[path] {
				case "remote":
					continue
				case "local":
				default:
					conflicts = append(conflicts, path)
					continue
				}
			}
			if _, ok := next[k]; !ok {
				delete(out, k)
			} else {
				out[k] = y
			}
		}
		return out
	}
	result := merge("", e.Base, e.Next, remote)
	sort.Strings(conflicts)
	return result, conflicts
}

func WriteDesktopRow(ctx context.Context, tx *sql.Tx, kind, id string, row DesktopRow) error {
	cols := strings.Fields(desktopColumns[kind])
	if len(cols) == 0 || id == "" {
		return ErrInvalid
	}
	if row == nil {
		_, err := tx.ExecContext(ctx, "DELETE FROM "+kind+" WHERE "+cols[0]+"=?", id)
		return err
	}
	if DesktopKey(row, kind) != id || len(row) != len(cols) {
		return ErrInvalid
	}
	var args []any
	var updates []string
	for i, k := range cols {
		v, ok := row[k]
		if !ok {
			return ErrInvalid
		}
		switch v.(type) {
		case string, int, int64, float64, nil:
		default:
			return ErrInvalid
		}
		args = append(args, v)
		if i != 0 {
			updates = append(updates, k+"=excluded."+k)
		}
	}
	if kind == "users" {
		cols = append(cols, "pw_hash")
		args = append(args, "!offline")
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO "+kind+"("+strings.Join(cols, ",")+") VALUES (?"+strings.Repeat(",?", len(args)-1)+") ON CONFLICT("+cols[0]+") DO UPDATE SET "+strings.Join(updates, ","), args...)
	if err == nil && kind == "record" {
		// SQLite triggers invalidate previous login evidence on identity changes.
		// Apply the final explicit status only after those triggers have run.
		_, err = tx.ExecContext(ctx, "UPDATE record SET login_status=? WHERE id=? AND login_status<>?", row["login_status"], id, row["login_status"])
	}
	return err
}

func (s *Store) RefreshDesktop(ctx context.Context, tx *sql.Tx, all bool, ids map[int64]bool) (func(), error) {
	view := s
	if all {
		view = &Store{fields: &fieldCache{}, recordColumns: s.recordColumns}
		if err := view.fields.load(ctx, tx); err != nil {
			return nil, err
		}
	}
	var updates = map[int64]searchEntry{}
	if all {
		var err error
		updates, err = view.reindexWhere(ctx, tx, "1=1")
		if err != nil {
			return nil, err
		}
	} else {
		for id := range ids {
			r, err := view.getRaw(ctx, tx, id)
			if err != nil {
				return nil, err
			}
			e, err := view.indexRecord(ctx, tx, id, r.meta(), r.fields)
			if err != nil {
				return nil, err
			}
			updates[id] = e
		}
	}
	return func() {
		if all {
			s.fields.mu.Lock()
			s.fields.list, s.fields.byID = view.fields.list, view.fields.byID
			s.fields.mu.Unlock()
			s.search.mu.Lock()
			s.search.m = updates
			s.search.mu.Unlock()
			return
		}
		s.search.put(updates)
	}, nil
}
