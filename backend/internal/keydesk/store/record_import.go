// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"errors"
	"maps"
	"strconv"
	"strings"

	"ant-chrome/backend/internal/keydesk/auth"
)

const (
	maxRecordImport       = 500
	recordImportSeparator = "----"
)

var pastedLineBreaks = strings.NewReplacer("\r\n", "\n", "\r", "\n")

type RecordImportInput struct {
	GroupID int64          `json:"group_id"`
	Text    string         `json:"text"`
	Fields  map[string]any `json:"fields"`
}

type RecordImportResult struct {
	Created []int64 `json:"created"`
	Skipped int     `json:"skipped"`
}

type recordImportRow struct {
	source  string
	mailbox bool
	in      RecordInput
}

// Passwords can contain separators. The first complete seed ends the credentials.
func importCredentialPrefix(rest string) string {
	parts := strings.Split(rest, recordImportSeparator)
	end := len(parts[0])
	for i := 1; i+1 < len(parts); i++ {
		end += len(recordImportSeparator) + len(parts[i])
		if auth.IsCompleteSecret(strings.TrimSpace(parts[i])) {
			return rest[:end]
		}
		// A URL starts the notes even when the preceding seed is malformed.
		next := strings.ToLower(strings.TrimSpace(parts[i+1]))
		if strings.HasPrefix(next, "http://") || strings.HasPrefix(next, "https://") {
			return rest[:end]
		}
	}
	return rest
}

// Look for the delimiter after the address. A pipe can occur in the local
// part of a legacy address, password or suffix, and a token can contain ----.
func isMailboxImport(line string) bool {
	afterAt := strings.IndexByte(line, '@') + 1
	beforeDashes, _, _ := strings.Cut(line[afterAt:], recordImportSeparator)
	return strings.Contains(beforeDashes, "|")
}

func parseRecordImport(in RecordImportInput) ([]recordImportRow, error) {
	text := pastedLineBreaks.Replace(in.Text)
	var rows []recordImportRow
	for i, line := range strings.Split(text, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if len(rows) == maxRecordImport {
			return nil, invalid("一次最多导入 %d 条记录", maxRecordImport)
		}
		if isMailboxImport(line) {
			parts := strings.SplitN(line, "|", 5)
			if len(parts) != 4 || strings.TrimSpace(parts[1]) == "" || strings.TrimSpace(parts[2]) == "" || strings.TrimSpace(parts[3]) == "" {
				return nil, invalid("第 %d 行格式不正确，请完整填写邮箱|密码|令牌|客户端 ID", i+1)
			}
			email := strings.TrimSpace(parts[0])
			if _, domain, _ := strings.Cut(email, "@"); accountEmail(email) == "" || !strings.Contains(domain, ".") {
				return nil, invalid("第 %d 行的邮箱格式不正确", i+1)
			}
			// Like quick recognition, only the mailbox address is a login field.
			rows = append(rows, recordImportRow{source: line, mailbox: true, in: RecordInput{
				GroupID: in.GroupID, Username: email,
			}})
			continue
		}
		username, rest, found := strings.Cut(line, recordImportSeparator)
		credentials := importCredentialPrefix(rest)
		// Splitting from the right preserves any trailing hyphen in the password.
		last := strings.LastIndex(credentials, recordImportSeparator)
		if !found || last < 0 {
			return nil, invalid("第 %d 行格式不正确，请使用邮箱----密码----2FA密钥或邮箱|密码|令牌|客户端 ID", i+1)
		}
		if accountEmail(username) == "" {
			return nil, invalid("第 %d 行的邮箱格式不正确", i+1)
		}
		if last == 0 {
			return nil, invalid("第 %d 行的密码为空", i+1)
		}
		password := credentials[:last]
		secret := strings.TrimSpace(credentials[last+len(recordImportSeparator):])
		if !auth.IsCompleteSecret(secret) {
			return nil, invalid("第 %d 行的 2FA 密钥无效，请填写 Base32 密钥", i+1)
		}
		rows = append(rows, recordImportRow{source: line, in: RecordInput{
			GroupID: in.GroupID, Username: username, Password: password, TOTPSecret: secret,
		}})
	}
	if len(rows) == 0 {
		return nil, invalid("请填写要导入的记录")
	}
	return rows, nil
}

func appendImportSource(fields map[string]any, key, line string) {
	if key == "" {
		return
	}
	value := fields[key]
	text, ok := value.(string)
	if value != nil && !ok {
		return // Let normal field validation report the invalid value.
	}
	for _, existing := range strings.FieldsFunc(text, func(r rune) bool { return r == '\r' || r == '\n' }) {
		if existing == line {
			return
		}
	}
	if text != "" && !strings.HasSuffix(text, "\r") && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	fields[key] = text + line
}

func (s *Store) activeField(role, typ string) (Field, bool) {
	for _, field := range s.fields.all() {
		if field.Role == role && field.Type == typ && !field.Archived {
			return field, true
		}
	}
	return Field{}, false
}

func (s *Store) notesField() (Field, bool) {
	return s.activeField("notes", FieldTextarea)
}

// ImportRecords skips duplicate usernames and commits all new records in one transaction.
func (s *Store) ImportRecords(ctx context.Context, userID int64, in RecordImportInput) (RecordImportResult, error) {
	rows, err := parseRecordImport(in)
	if err != nil {
		return RecordImportResult{}, err
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	var notesKey, rawInfoKey string
	if field, ok := s.notesField(); ok {
		notesKey = strconv.FormatInt(field.ID, 10)
	}
	if field, ok := s.activeField(RawInfoRole, FieldSecret); ok {
		rawInfoKey = strconv.FormatInt(field.ID, 10)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return RecordImportResult{}, err
	}
	defer tx.Rollback()
	created := make([]int64, 0, len(rows))
	updates := make(map[int64]searchEntry, len(rows))
	for _, row := range rows {
		row.in.Fields = make(map[string]any, len(in.Fields)+2)
		maps.Copy(row.in.Fields, in.Fields)
		appendImportSource(row.in.Fields, notesKey, row.source)
		if row.mailbox {
			appendImportSource(row.in.Fields, rawInfoKey, row.source)
		}
		record, entry, err := s.insertRecord(ctx, tx, userID, row.in)
		if err != nil {
			var duplicate *DuplicateEmailError
			if errors.As(err, &duplicate) {
				// insertRecord checks for duplicates before writing, including earlier rows in this transaction.
				continue
			}
			return RecordImportResult{}, err
		}
		created = append(created, record.id)
		updates[record.id] = entry
	}
	if err := tx.Commit(); err != nil {
		return RecordImportResult{}, err
	}
	s.search.put(updates)
	return RecordImportResult{Created: created, Skipped: len(rows) - len(created)}, nil
}
