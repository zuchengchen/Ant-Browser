package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strconv"
)

type RecordInfoScope struct {
	GroupID int64
	Deleted bool
}

type RecordInfoResult struct {
	Updated     []string `json:"updated"`
	Unavailable []string `json:"unavailable"`
	Unbound     []string `json:"unbound"`
}

func (r RecordInfoResult) HasReadings() bool {
	return len(r.Unavailable)+len(r.Unbound) < len(infoRoles)+1
}

// ProjectMofaRecordInfo applies a pending observation at the existing record
// version. Key assigns the next canonical version and history on acceptance.
func (s *Store) ProjectMofaRecordInfo(ctx context.Context, tx *sql.Tx, id int64, values map[string]any) (RecordInfoResult, error) {
	result := RecordInfoResult{Updated: []string{}, Unavailable: []string{}, Unbound: []string{}}
	record, err := s.getRaw(ctx, tx, id)
	if err != nil {
		return result, err
	}
	bound := make(map[string]Field)
	for _, field := range s.ListFields(false) {
		bound[field.Role] = field
	}
	for _, role := range infoRoles {
		field, ok := bound[role]
		if !ok {
			result.Unbound = append(result.Unbound, role)
			continue
		}
		value, present := values[role]
		if field.Type == FieldSelect {
			choice, valid := value.(string)
			present = valid && slices.Contains(field.Options, choice)
		}
		if !present {
			result.Unavailable = append(result.Unavailable, role)
			continue
		}
		key := strconv.FormatInt(field.ID, 10)
		if record.fields[key] != value {
			record.fields[key] = value
			result.Updated = append(result.Updated, role)
		}
	}
	value, present := values["schedulable"]
	if !present {
		result.Unavailable = append(result.Unavailable, "schedulable")
	} else {
		enabled, known := value.(bool)
		state := sql.NullBool{Bool: enabled, Valid: known}
		if state != record.schedulable {
			record.schedulable = state
			result.Updated = append(result.Updated, "schedulable")
		}
	}
	if len(result.Updated) == 0 {
		return result, nil
	}
	fields, err := json.Marshal(record.fields)
	if err != nil {
		return result, err
	}
	_, err = tx.ExecContext(ctx, "UPDATE record SET fields=?,schedulable=? WHERE id=?", string(fields), record.schedulable, id)
	return result, err
}
