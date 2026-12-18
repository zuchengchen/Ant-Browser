package store

import (
	"context"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestAppendSettledPrefixSetsKeyRefreshed(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "settlement.db"), make([]byte, 32), Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	const actor = 1
	if _, err := s.DB().ExecContext(ctx, `INSERT INTO users(id, username, pw_hash, created_at) VALUES (?, 'settlement-test', '', ?)`, actor, now()); err != nil {
		t.Fatal(err)
	}
	group, err := s.CreateGroup(ctx, "Settlement test")
	if err != nil {
		t.Fatal(err)
	}
	var refresh Field
	for _, field := range s.ListFields(false) {
		if field.Role == "key_refreshed" {
			refresh = field
			break
		}
	}
	if refresh.ID == 0 {
		t.Fatal("key_refreshed role is missing")
	}
	// Look up the configured role even after someone renames its field.
	refreshLabel := "刷新状态测试"
	if _, err := s.UpdateField(ctx, refresh.ID, FieldPatch{Name: &refreshLabel}); err != nil {
		t.Fatal(err)
	}
	other, err := s.CreateField(ctx, "Unrelated test field", FieldText, nil)
	if err != nil {
		t.Fatal(err)
	}
	refreshKey := strconv.FormatInt(refresh.ID, 10)
	otherKey := strconv.FormatInt(other.ID, 10)

	for _, tc := range []struct {
		name, prefix, before string
		wantChanges          int
	}{
		{name: "mark and refresh together", prefix: "试用", before: "否", wantChanges: 2},
		{name: "already marked with no", prefix: "试用已结算", before: "否", wantChanges: 1},
		{name: "already marked with legacy missing value", prefix: "试用已结算", wantChanges: 1},
		{name: "already refreshed", prefix: "试用", before: "是", wantChanges: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prefix := tc.prefix
			record, err := s.CreateRecord(ctx, actor, RecordInput{
				GroupID: group.ID, Prefix: &prefix,
				Fields: map[string]any{refreshKey: tc.before, otherKey: "keep me"},
			})
			if err != nil {
				t.Fatal(err)
			}
			if tc.before == "" {
				// A record predating the field can have no JSON entry at all.
				if _, err := s.DB().ExecContext(ctx, `UPDATE record SET fields = json_remove(fields, ?) WHERE id = ?`,
					`$."`+refreshKey+`"`, record.ID); err != nil {
					t.Fatal(err)
				}
			}

			updated, changed, err := s.AppendSettledPrefix(ctx, actor, record.ID)
			if err != nil || !changed {
				t.Fatalf("settlement did not update: changed=%v, err=%v", changed, err)
			}
			if updated.Version != record.Version+1 || updated.Prefix != "试用已结算" ||
				updated.Fields[refreshKey] != "是" || updated.Fields[otherKey] != "keep me" {
				t.Fatalf("unexpected settlement result: %+v", updated)
			}
			retry, changed, err := s.AppendSettledPrefix(ctx, actor, record.ID)
			if err != nil || changed || retry.Version != updated.Version || retry.Prefix != updated.Prefix ||
				retry.Fields[refreshKey] != "是" {
				t.Fatalf("settlement retry was not idempotent: changed=%v, record=%+v, err=%v", changed, retry, err)
			}

			history, err := s.History(ctx, record.ID)
			if err != nil || len(history) != 2 {
				t.Fatalf("expected one create and one settlement history entry, got %+v, err=%v", history, err)
			}
			var changes []Change
			for _, entry := range history {
				if entry.Action == "update" {
					changes = entry.Changes
				}
			}
			if len(changes) != tc.wantChanges {
				t.Fatalf("settlement recorded %d changes, want %d: %+v", len(changes), tc.wantChanges, changes)
			}
			byField := make(map[string]Change, len(changes))
			for _, change := range changes {
				byField[change.Field] = change
			}
			if !strings.Contains(tc.prefix, "已结算") {
				if change := byField["prefix"]; change.Old != tc.prefix || change.New != "试用已结算" {
					t.Fatalf("history did not record the prefix change: %+v", change)
				}
			}
			if tc.before != "是" {
				if change := byField[refreshKey]; change.Label != refreshLabel || change.New != "是" ||
					(tc.before != "" && change.Old != tc.before) {
					t.Fatalf("history did not record the refresh change: %+v", change)
				}
			}
		})
	}

	t.Run("history error rolls back both changes", func(t *testing.T) {
		prefix := "回滚测试"
		record, err := s.CreateRecord(ctx, actor, RecordInput{
			GroupID: group.ID, Prefix: &prefix, Fields: map[string]any{refreshKey: "否"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.DB().ExecContext(ctx, `
CREATE TRIGGER fail_settlement_history BEFORE INSERT ON history WHEN NEW.action = 'update'
BEGIN
 SELECT RAISE(ABORT, 'fixture settlement history failure');
END;`); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := s.DB().ExecContext(ctx, `DROP TRIGGER fail_settlement_history`); err != nil {
				t.Error(err)
			}
		})
		if _, changed, err := s.AppendSettledPrefix(ctx, actor, record.ID); changed || err == nil ||
			!strings.Contains(err.Error(), "fixture settlement history failure") {
			t.Fatalf("settlement did not surface write failure: changed=%v, err=%v", changed, err)
		}
		after, err := s.getRaw(ctx, s.DB(), record.ID)
		if err != nil || after.version != record.Version || after.prefix != prefix || after.fields[refreshKey] != "否" {
			t.Fatalf("failed settlement changed the stored record: %+v, err=%v", after, err)
		}
	})

	t.Run("unavailable refresh field leaves existing value", func(t *testing.T) {
		for _, name := range []string{"missing yes option", "unbound role"} {
			t.Run(name, func(t *testing.T) {
				record, err := s.CreateRecord(ctx, actor, RecordInput{
					GroupID: group.ID, Fields: map[string]any{refreshKey: "否"},
				})
				if err != nil {
					t.Fatal(err)
				}
				fieldPatch := FieldPatch{}
				if name == "unbound role" {
					role := ""
					fieldPatch.Role = &role
				} else {
					options := []string{"否"}
					fieldPatch.Options = &options
				}
				if _, err := s.UpdateField(ctx, refresh.ID, fieldPatch); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if _, err := s.UpdateField(ctx, refresh.ID, FieldPatch{Role: &refresh.Role, Options: &refresh.Options}); err != nil {
						t.Error(err)
					}
				})
				updated, changed, err := s.AppendSettledPrefix(ctx, actor, record.ID)
				if err != nil || !changed || updated.Version != record.Version+1 ||
					updated.Prefix != "已结算" || updated.Fields[refreshKey] != "否" {
					t.Fatalf("unavailable refresh field affected settlement: changed=%v, record=%+v, err=%v", changed, updated, err)
				}
			})
		}
	})
}
