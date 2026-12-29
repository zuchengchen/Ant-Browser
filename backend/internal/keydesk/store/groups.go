// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"sync"
)

// Group is a record folder.
type Group struct {
	ID           int64  `json:"id"`
	Name         string `json:"name"`
	Sort         int64  `json:"sort"`
	Count        int64  `json:"count"`
	DeletedCount int64  `json:"deleted_count"`
}

const soldGroupName = "已出售"
const deletedGroupName = "已删除"
const defaultGroupName = "默认分组"

const groupCounts = `SELECT g.id, g.name, g.sort,
	(SELECT count(*) FROM record r WHERE r.group_id = g.id AND r.deleted_at IS NULL),
	(SELECT count(*) FROM record r WHERE r.group_id = g.id AND r.deleted_at IS NOT NULL)
	FROM grp g`

// ListGroups returns live and deleted counts by original group.
func (s *Store) ListGroups(ctx context.Context) ([]Group, error) {
	rows, err := s.db.QueryContext(ctx, groupCounts+` ORDER BY g.sort, g.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Group{}
	for rows.Next() {
		var g Group
		if err := rows.Scan(&g.ID, &g.Name, &g.Sort, &g.Count, &g.DeletedCount); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) getGroup(ctx context.Context, q queryer, id int64) (Group, error) {
	var g Group
	err := q.QueryRowContext(ctx, groupCounts+` WHERE g.id = ?`, id).Scan(&g.ID, &g.Name, &g.Sort, &g.Count, &g.DeletedCount)
	if errors.Is(err, sql.ErrNoRows) {
		return g, ErrNotFound
	}
	return g, err
}

// soldGroupID finds or creates the destination in the same transaction as the record save.
func soldGroupID(ctx context.Context, tx *sql.Tx) (int64, error) {
	var id int64
	err := tx.QueryRowContext(ctx, `SELECT id FROM grp WHERE name = ?`, soldGroupName).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		res, err := tx.ExecContext(ctx, `INSERT INTO grp (id, name, sort) VALUES (desk_id(), ?, (SELECT coalesce(max(sort), 0) + 1 FROM grp))`, soldGroupName)
		if err != nil {
			return 0, err
		}
		return res.LastInsertId()
	}
	return id, err
}

// CreateGroup appends a new group at the end of the list.
func (s *Store) CreateGroup(ctx context.Context, name string) (Group, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return Group{}, ErrInvalid
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	res, err := s.db.ExecContext(ctx, `INSERT INTO grp (id, name, sort) VALUES (desk_id(), ?, (SELECT coalesce(max(sort), 0) + 1 FROM grp))`, name)
	if isUnique(err) {
		return Group{}, ErrGroupNameTaken
	}
	if err != nil {
		return Group{}, err
	}
	id, _ := res.LastInsertId()
	return s.getGroup(ctx, s.db, id)
}

// UpdateGroup renames and/or reorders a group. A rename re-indexes its records so that
// searching by group name keeps working.
func (s *Store) UpdateGroup(ctx context.Context, id int64, name *string, sort *int64) (Group, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Group{}, err
	}
	defer tx.Rollback()
	if _, err := s.getGroup(ctx, tx, id); err != nil {
		return Group{}, err
	}
	var updates map[int64]searchEntry
	if name != nil {
		n := strings.TrimSpace(*name)
		if n == "" {
			return Group{}, ErrInvalid
		}
		if _, err := tx.ExecContext(ctx, `UPDATE grp SET name = ? WHERE id = ?`, n, id); isUnique(err) {
			return Group{}, ErrGroupNameTaken
		} else if err != nil {
			return Group{}, err
		}
		if updates, err = s.reindexWhere(ctx, tx, `r.group_id = ?`, id); err != nil {
			return Group{}, err
		}
	}
	if sort != nil {
		if _, err := tx.ExecContext(ctx, `UPDATE grp SET sort = ? WHERE id = ?`, *sort, id); err != nil {
			return Group{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return Group{}, err
	}
	s.search.put(updates)
	return s.getGroup(ctx, s.db, id)
}

// DeleteGroup removes a group with no live records. Trashed records retain their
// deleted status and get a different group for eventual restoration.
func (s *Store) DeleteGroup(ctx context.Context, userID, id int64) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.beginDesktopWrite(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	group, err := s.getGroup(ctx, tx, id)
	if err != nil {
		return err
	}
	if group.Count > 0 {
		return ErrGroupNotEmpty
	}
	var updates map[int64]searchEntry
	if group.DeletedCount > 0 {
		destinationID, err := groupRecoveryDestination(ctx, tx, group)
		if err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, `SELECT id FROM record WHERE group_id = ? AND deleted_at IS NOT NULL ORDER BY id`, id)
		if err != nil {
			return err
		}
		defer rows.Close()
		var ids []int64
		for rows.Next() {
			var recordID int64
			if err := rows.Scan(&recordID); err != nil {
				return err
			}
			ids = append(ids, recordID)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if _, updates, err = s.moveRecords(ctx, tx, userID, RecordMoveInput{IDs: ids, GroupID: destinationID}); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM grp WHERE id = ?`, id); err != nil {
		return err
	}
	if err := commitDesktopWrite(ctx, tx); err != nil {
		return err
	}
	s.search.put(updates)
	return nil
}

func groupRecoveryDestination(ctx context.Context, tx *sql.Tx, source Group) (int64, error) {
	var id int64
	err := tx.QueryRowContext(ctx, `SELECT id FROM grp WHERE id <> ? AND name NOT IN (?, ?)
		ORDER BY name <> ?, sort, id LIMIT 1`, source.ID, soldGroupName, deletedGroupName, defaultGroupName).Scan(&id)
	if !errors.Is(err, sql.ErrNoRows) {
		return id, err
	}
	name := defaultGroupName
	if source.Name == name {
		name = "未分组"
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO grp (id, name, sort) VALUES (desk_id(), ?, (SELECT coalesce(max(sort), 0) + 1 FROM grp))`, name)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// Field types.
const (
	FieldText     = "text"
	FieldTextarea = "textarea"
	FieldNumber   = "number"
	FieldDate     = "date"
	FieldSelect   = "select"
	FieldSecret   = "secret"
)

var validFieldTypes = map[string]bool{
	FieldText: true, FieldTextarea: true, FieldNumber: true, FieldDate: true, FieldSelect: true, FieldSecret: true,
}

// Field is a site-wide configurable record field.
type Field struct {
	ID       int64    `json:"id"`
	Name     string   `json:"name"`
	Type     string   `json:"type"`
	Options  []string `json:"options"`
	Sort     int64    `json:"sort"`
	Hidden   bool     `json:"hidden"`
	Archived bool     `json:"archived"`
	Role     string   `json:"role"`
}

// fieldCache keeps field definitions in memory; they are read on every record request
// and change rarely.
type fieldCache struct {
	mu   sync.RWMutex
	list []Field
	byID map[int64]Field
}

type queryer interface {
	QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, q string, args ...any) *sql.Row
	ExecContext(ctx context.Context, q string, args ...any) (sql.Result, error)
}

func (c *fieldCache) load(ctx context.Context, q queryer) error {
	rows, err := q.QueryContext(ctx, `SELECT id, name, type, options, sort, hidden, archived FROM field_def ORDER BY sort, id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []Field{}
	byID := map[int64]Field{}
	for rows.Next() {
		var f Field
		var opts string
		if err := rows.Scan(&f.ID, &f.Name, &f.Type, &opts, &f.Sort, &f.Hidden, &f.Archived); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(opts), &f.Options); err != nil || f.Options == nil {
			f.Options = []string{}
		}
		list = append(list, f)
		byID[f.ID] = f
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	business, err := readBusiness(ctx, q)
	if err != nil {
		return err
	}
	for i := range list {
		for role, id := range business.FieldRoles {
			if list[i].ID == id {
				list[i].Role = role
				break
			}
		}
		byID[list[i].ID] = list[i]
	}
	c.mu.Lock()
	c.list, c.byID = list, byID
	c.mu.Unlock()
	return nil
}

func (c *fieldCache) all() []Field {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.list
}

func (c *fieldCache) get(id int64) (Field, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	f, ok := c.byID[id]
	return f, ok
}

// ListFields returns field definitions, optionally including archived ones.
func (s *Store) ListFields(includeArchived bool) []Field {
	out := []Field{}
	for _, f := range s.fields.all() {
		if includeArchived || !f.Archived {
			out = append(out, f)
		}
	}
	return out
}

func cleanOptions(typ string, opts []string) []string {
	out := []string{}
	if typ != FieldSelect {
		return out
	}
	seen := map[string]bool{}
	for _, o := range opts {
		o = strings.TrimSpace(o)
		if o != "" && !seen[o] {
			seen[o] = true
			out = append(out, o)
		}
	}
	return out
}

// CreateField adds a field at the end of the list.
func (s *Store) CreateField(ctx context.Context, name, typ string, options []string) (Field, error) {
	name = strings.TrimSpace(name)
	if name == "" || !validFieldTypes[typ] {
		return Field{}, ErrInvalid
	}
	opts, _ := json.Marshal(cleanOptions(typ, options))
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Field{}, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `INSERT INTO field_def (id, name, type, options, sort) VALUES (desk_id(), ?, ?, ?, (SELECT coalesce(max(sort), 0) + 1 FROM field_def))`, name, typ, string(opts))
	if err != nil {
		return Field{}, err
	}
	id, _ := res.LastInsertId()
	if role := matchingRole(name, typ, cleanOptions(typ, options)); role != "" {
		config, err := readBusiness(ctx, tx)
		if err != nil {
			return Field{}, err
		}
		if config.Version > 0 && config.FieldRoles[role] == 0 {
			if err := bindFieldRole(ctx, tx, id, role); err != nil {
				return Field{}, err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return Field{}, err
	}
	if err := s.fields.load(ctx, s.db); err != nil {
		return Field{}, err
	}
	f, _ := s.fields.get(id)
	return f, nil
}

// FieldPatch lists the mutable attributes of a field; the type is immutable.
type FieldPatch struct {
	Name     *string   `json:"name"`
	Options  *[]string `json:"options"`
	Sort     *int64    `json:"sort"`
	Hidden   *bool     `json:"hidden"`
	Archived *bool     `json:"archived"`
	Role     *string   `json:"role"`
}

// UpdateField applies a patch. Changes to whether the field is searchable re-index all records.
func (s *Store) UpdateField(ctx context.Context, id int64, p FieldPatch) (Field, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	cur, ok := s.fields.get(id)
	if !ok {
		return Field{}, ErrNotFound
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Field{}, err
	}
	defer tx.Rollback()
	if p.Name != nil {
		n := strings.TrimSpace(*p.Name)
		if n == "" {
			return Field{}, ErrInvalid
		}
		if _, err := tx.ExecContext(ctx, `UPDATE field_def SET name = ? WHERE id = ?`, n, id); err != nil {
			return Field{}, err
		}
	}
	if p.Options != nil {
		if isSettlementRole(cur.Role) && (p.Role == nil || isSettlementRole(*p.Role)) && (!contains(*p.Options, "是") || !contains(*p.Options, "否")) {
			return Field{}, invalid("盈利结算用途必须保留「是」「否」选项")
		}
		opts, _ := json.Marshal(cleanOptions(cur.Type, *p.Options))
		if _, err := tx.ExecContext(ctx, `UPDATE field_def SET options = ? WHERE id = ?`, string(opts), id); err != nil {
			return Field{}, err
		}
	}
	if p.Sort != nil {
		if _, err := tx.ExecContext(ctx, `UPDATE field_def SET sort = ? WHERE id = ?`, *p.Sort, id); err != nil {
			return Field{}, err
		}
	}
	if p.Hidden != nil {
		if _, err := tx.ExecContext(ctx, `UPDATE field_def SET hidden = ? WHERE id = ?`, *p.Hidden, id); err != nil {
			return Field{}, err
		}
	}
	reindex := false
	if p.Archived != nil && *p.Archived != cur.Archived {
		if _, err := tx.ExecContext(ctx, `UPDATE field_def SET archived = ? WHERE id = ?`, *p.Archived, id); err != nil {
			return Field{}, err
		}
		reindex = true
	}
	if p.Role != nil {
		if err := bindFieldRole(ctx, tx, id, *p.Role); err != nil {
			return Field{}, err
		}
		reindex = reindex || IsBillingRole(cur.Role) != IsBillingRole(*p.Role)
	}
	if err := s.fields.load(ctx, tx); err != nil {
		return Field{}, err
	}
	var updates map[int64]searchEntry
	if reindex {
		if updates, err = s.reindexWhere(ctx, tx, `1 = 1`); err != nil {
			s.fields.load(ctx, s.db)
			return Field{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		s.fields.load(ctx, s.db)
		return Field{}, err
	}
	s.search.put(updates)
	f, _ := s.fields.get(id)
	return f, nil
}
