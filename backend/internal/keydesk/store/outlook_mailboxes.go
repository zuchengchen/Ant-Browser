// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

const outlookMailboxPageSize = 50
const maxOutlookMailboxImport = 500

var ErrOutlookMailboxEmpty = errors.New("outlook_mailbox_empty")

type OutlookMailbox struct {
	ID    int64  `json:"id"`
	Email string `json:"email"`
	Used  bool   `json:"used"`
}

type OutlookMailboxStock struct {
	Available int              `json:"available"`
	Used      int              `json:"used"`
	PageSize  int              `json:"page_size"`
	Items     []OutlookMailbox `json:"items"`
}

// ListOutlookMailboxes returns mailbox addresses and usage from one read snapshot.
func (s *Store) ListOutlookMailboxes(ctx context.Context, offset int) (OutlookMailboxStock, error) {
	stock := OutlookMailboxStock{PageSize: outlookMailboxPageSize, Items: []OutlookMailbox{}}
	rows, err := s.db.QueryContext(ctx, `SELECT totals.available, totals.used,
		COALESCE(page.id, 0), COALESCE(page.email, ''), page.used_at IS NOT NULL
		FROM (SELECT COUNT(*) - COUNT(used_at) AS available, COUNT(used_at) AS used FROM outlook_mailbox) AS totals
		LEFT JOIN (SELECT id, email, used_at FROM outlook_mailbox ORDER BY id DESC LIMIT ? OFFSET ?) AS page ON TRUE
		ORDER BY page.id DESC`, stock.PageSize, max(0, offset))
	if err != nil {
		return stock, err
	}
	defer rows.Close()
	for rows.Next() {
		var item OutlookMailbox
		if err := rows.Scan(&stock.Available, &stock.Used, &item.ID, &item.Email, &item.Used); err != nil {
			return stock, err
		}
		if item.ID != 0 {
			stock.Items = append(stock.Items, item)
		}
	}
	return stock, rows.Err()
}

type OutlookMailboxImportResult struct {
	Added      int `json:"added"`
	Duplicates int `json:"duplicates"`
}

type outlookMailboxLine struct {
	email  string
	source string
}

func splitOutlookMailboxLine(line string) (address, password, emailCodeURL string) {
	address, rest, _ := strings.Cut(line, "----")
	password, extra, found := strings.Cut(rest, "\t")
	address = strings.TrimSpace(address)
	if found {
		emailCodeURL = mailboxEmailCodeURL(extra)
	}
	if emailCodeURL == "" {
		password, emailCodeURL = splitTrailingMailboxEmailCodeURL(password)
	}
	return address, password, emailCodeURL
}

func mailboxEmailCodeURL(text string) string {
	lower := strings.ToLower(text)
	start := -1
	for _, scheme := range []string{"https://", "http://"} {
		if i := strings.Index(lower, scheme); i >= 0 && (start < 0 || i < start) {
			start = i
		}
	}
	if start < 0 {
		return ""
	}
	rest := text[start:]
	if end := strings.IndexAny(rest, " \t\r\n"); end >= 0 {
		rest = rest[:end]
	}
	return normalizeMailboxEmailCodeURL(rest)
}

func normalizeMailboxEmailCodeURL(value string) string {
	if value == "" || len(value) > 2048 || strings.ContainsAny(value, " \t\r\n") {
		return ""
	}
	u, err := url.Parse(value)
	if err != nil || u.Host == "" || u.User != nil || u.Scheme != "http" && u.Scheme != "https" {
		return ""
	}
	return value
}

func splitTrailingMailboxEmailCodeURL(password string) (string, string) {
	inbox := mailboxEmailCodeURL(password)
	if inbox == "" {
		return password, ""
	}
	i := strings.Index(password, inbox)
	if i <= 0 {
		return password, ""
	}
	prefix := password[:i]
	if strings.TrimSpace(prefix) == "" || strings.TrimRight(prefix, " \t") == prefix {
		return password, ""
	}
	return strings.TrimRight(prefix, " \t"), inbox
}

func assignedOutlookMailboxCredentials(email, source string) (address, password, emailCodeURL string, valid bool) {
	address, password, emailCodeURL = splitOutlookMailboxLine(source)
	return address, password, emailCodeURL, email != "" && accountEmail(address) == email &&
		strings.TrimSpace(password) != "" && !strings.ContainsAny(password, "\r\n")
}

func parseOutlookMailboxLines(text string) ([]outlookMailboxLine, error) {
	var mailboxes []outlookMailboxLine
	for i, line := range strings.Split(pastedLineBreaks.Replace(text), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if len(mailboxes) == maxOutlookMailboxImport {
			return nil, invalid("一次最多导入 %d 条 OL 邮箱", maxOutlookMailboxImport)
		}
		address, password, _ := splitOutlookMailboxLine(line)
		if strings.TrimSpace(password) == "" {
			return nil, invalid("第 %d 行格式不正确，请填写邮箱----密码", i+1)
		}
		email := accountEmail(address)
		if email == "" {
			return nil, invalid("第 %d 行的邮箱格式不正确", i+1)
		}
		mailboxes = append(mailboxes, outlookMailboxLine{email: email, source: line})
	}
	if len(mailboxes) == 0 {
		return nil, invalid("请填写要导入的 OL 邮箱")
	}
	return mailboxes, nil
}

// ImportOutlookMailboxes adds a batch in input order and skips existing addresses.
func (s *Store) ImportOutlookMailboxes(ctx context.Context, text string) (OutlookMailboxImportResult, error) {
	var result OutlookMailboxImportResult
	mailboxes, err := parseOutlookMailboxLines(text)
	if err != nil {
		return result, err
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return result, err
	}
	defer tx.Rollback()
	for _, item := range mailboxes {
		res, err := tx.ExecContext(ctx, `INSERT INTO outlook_mailbox (id, email, source_line) VALUES (desk_id(), ?, ?)
			ON CONFLICT(email) DO NOTHING`, item.email, item.source)
		if err != nil {
			return OutlookMailboxImportResult{}, err
		}
		added, err := res.RowsAffected()
		if err != nil {
			return OutlookMailboxImportResult{}, err
		}
		result.Added += int(added)
	}
	if err := tx.Commit(); err != nil {
		return OutlookMailboxImportResult{}, err
	}
	result.Duplicates = len(mailboxes) - result.Added
	return result, nil
}

func assignedOutlookMailboxEmail(ctx context.Context, q queryer, recordID, version int64) (string, error) {
	var email string
	err := q.QueryRowContext(ctx, `SELECT COALESCE((SELECT email FROM outlook_mailbox WHERE record_id = ? AND record_version <= ?), '')`, recordID, version).Scan(&email)
	return email, err
}

func (s *Store) notesText(r raw) string {
	field, ok := s.notesField()
	if !ok {
		return ""
	}
	return valueString(r.fields[strconv.FormatInt(field.ID, 10)])
}

func outlookMailboxFromNotes(notes, recordEmail string) (address, password, emailCodeURL string, ok bool) {
	record := accountEmail(recordEmail)
	for _, line := range strings.Split(pastedLineBreaks.Replace(notes), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		nextAddress, nextPassword, nextURL := splitOutlookMailboxLine(line)
		email := accountEmail(nextAddress)
		if email == "" || email == record || strings.TrimSpace(nextPassword) == "" || strings.ContainsAny(nextPassword, "\r\n") {
			continue
		}
		address, password, emailCodeURL, ok = nextAddress, nextPassword, nextURL, true
	}
	return
}

func (s *Store) notedOutlookMailbox(ctx context.Context, q queryer, recordID int64) (address, password, emailCodeURL string, ok bool, err error) {
	r, err := s.getRaw(ctx, q, recordID)
	if err != nil {
		return "", "", "", false, err
	}
	address, password, emailCodeURL, ok = outlookMailboxFromNotes(s.notesText(r), r.username)
	return address, password, emailCodeURL, ok, nil
}

func (s *Store) shouldSyncOutlookMailbox(ctx context.Context, q queryer, recordID, version int64) (bool, error) {
	email, err := assignedOutlookMailboxEmail(ctx, q, recordID, version)
	if err != nil || email != "" {
		return email != "", err
	}
	_, _, _, ok, err := s.notedOutlookMailbox(ctx, q, recordID)
	return ok, err
}

// LoadOutlookMailboxUsage reports the assignment as of the record snapshot in the response.
func (s *Store) LoadOutlookMailboxUsage(ctx context.Context, record *Record) error {
	email, err := assignedOutlookMailboxEmail(ctx, s.db, record.ID, record.Version)
	record.OutlookMailboxEmail = email
	record.OutlookMailboxUsed = email != ""
	return err
}

func appendOutlookMailboxLine(notes, line string) string {
	if notes == "" {
		return line
	}
	trailing := notes[len(strings.TrimRight(notes, "\r\n")):]
	newline := "\n"
	if strings.HasSuffix(trailing, "\r") {
		newline = "\r"
	}
	return notes + strings.Repeat(newline, max(0, 2-len(pastedLineBreaks.Replace(trailing)))) + line
}

// UseOutlookMailbox takes the oldest available entry and appends it to the latest notes.
// Retrying the same record returns the current record without consuming another entry.
func (s *Store) UseOutlookMailbox(ctx context.Context, userID, recordID int64) (Record, bool, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Record{}, false, err
	}
	defer tx.Rollback()
	r, err := s.getRaw(ctx, tx, recordID)
	if err != nil {
		return Record{}, false, err
	}
	email, err := assignedOutlookMailboxEmail(ctx, tx, recordID, r.version)
	if err != nil {
		return Record{}, false, err
	}
	added := email == ""
	if added {
		var entry searchEntry
		email, entry, err = s.assignNextOutlookMailbox(ctx, tx, userID, r)
		if err != nil {
			return Record{}, false, err
		}
		r, err = s.getRaw(ctx, tx, recordID)
		if err != nil {
			return Record{}, false, err
		}
		if err := tx.Commit(); err != nil {
			return Record{}, false, err
		}
		s.search.put(map[int64]searchEntry{recordID: entry})
	}
	rec := s.view(r, true)
	rec.OutlookMailboxUsed = true
	rec.OutlookMailboxEmail = email
	return rec, added, nil
}

func (s *Store) assignNextOutlookMailbox(ctx context.Context, tx *sql.Tx, userID int64, r raw) (string, searchEntry, error) {
	field, ok := s.notesField()
	if !ok {
		return "", searchEntry{}, invalid("请在字段设置中启用备注用途后再使用 OL 邮箱")
	}
	var id int64
	var email, source string
	err := tx.QueryRowContext(ctx, `SELECT id, email, source_line FROM outlook_mailbox WHERE used_at IS NULL ORDER BY id LIMIT 1`).Scan(&id, &email, &source)
	if errors.Is(err, sql.ErrNoRows) {
		return "", searchEntry{}, ErrOutlookMailboxEmpty
	}
	if err != nil {
		return "", searchEntry{}, err
	}
	if _, _, _, valid := assignedOutlookMailboxCredentials(email, source); !valid {
		return "", searchEntry{}, invalid("待领用的 OL 邮箱原始行无效")
	}
	if _, err := tx.ExecContext(ctx, `UPDATE outlook_mailbox SET record_id = ?, record_version = ?, used_at = ? WHERE id = ?`, r.id, r.version+1, now(), id); err != nil {
		return "", searchEntry{}, err
	}
	key := strconv.FormatInt(field.ID, 10)
	old := valueString(r.fields[key])
	notes := appendOutlookMailboxLine(old, source)
	r.fields[key] = notes
	changes := []Change{{Field: key, Label: field.Name, Old: old, New: notes, Secret: true}}
	entry, err := s.saveFieldChanges(ctx, tx, userID, r, "outlook_mailbox", changes)
	return email, entry, err
}

type OutlookMailboxBatchInput struct {
	IDs          []int64 `json:"ids"`
	GroupID      *int64  `json:"group_id"`
	DeletedGroup bool    `json:"deleted_group"`
	Deleted      bool    `json:"deleted"`
}

type OutlookMailboxBatchResult struct {
	Assigned    int `json:"assigned"`
	AlreadyUsed int `json:"already_used"`
	Shortage    int `json:"shortage"`
}

// Resolve the complete scope before consuming stock, including records beyond the list page.
func outlookMailboxTargets(ctx context.Context, tx *sql.Tx, in OutlookMailboxBatchInput) ([]int64, int, error) {
	where := "r.deleted_at IS NULL"
	if in.Deleted || in.DeletedGroup {
		where = "r.deleted_at IS NOT NULL"
	}
	var args []any
	var selected int
	switch {
	case in.IDs != nil:
		ids := slices.Clone(in.IDs)
		slices.Sort(ids)
		ids = slices.Compact(ids)
		if len(ids) == 0 || ids[0] <= 0 || in.GroupID != nil || in.DeletedGroup {
			return nil, 0, invalid("请选择有效记录，或单独指定一个分组")
		}
		selected = len(ids)
		data, _ := json.Marshal(ids)
		where += " AND r.id IN (SELECT value FROM json_each(?))"
		args = append(args, string(data))
	case in.GroupID != nil:
		if *in.GroupID <= 0 || in.Deleted || in.DeletedGroup {
			return nil, 0, invalid("请选择一个有效分组")
		}
		if _, err := groupName(ctx, tx, *in.GroupID); err != nil {
			return nil, 0, err
		}
		where += " AND r.group_id = ?"
		args = append(args, *in.GroupID)
	case !in.DeletedGroup || in.Deleted:
		return nil, 0, invalid("请选择一个分组或勾选记录")
	}
	rows, err := tx.QueryContext(ctx, `SELECT r.id, m.id IS NOT NULL FROM record r
		LEFT JOIN outlook_mailbox m ON m.record_id = r.id AND m.record_version <= r.version
		WHERE `+where+` ORDER BY r.id`, args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var pending []int64
	var used int
	for rows.Next() {
		var id int64
		var assigned bool
		if err := rows.Scan(&id, &assigned); err != nil {
			return nil, 0, err
		}
		if assigned {
			used++
		} else {
			pending = append(pending, id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	if selected > 0 && len(pending)+used != selected {
		return nil, 0, ErrNotFound
	}
	return pending, used, nil
}

// UseOutlookMailboxes assigns available stock in one transaction. Unfilled records can be retried after restocking.
func (s *Store) UseOutlookMailboxes(ctx context.Context, userID int64, in OutlookMailboxBatchInput) (OutlookMailboxBatchResult, error) {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return OutlookMailboxBatchResult{}, err
	}
	defer tx.Rollback()
	pending, used, err := outlookMailboxTargets(ctx, tx, in)
	if err != nil {
		return OutlookMailboxBatchResult{}, err
	}
	updates := make(map[int64]searchEntry)
	result := OutlookMailboxBatchResult{AlreadyUsed: used}
	for i, id := range pending {
		r, err := s.getRaw(ctx, tx, id)
		if err != nil {
			return OutlookMailboxBatchResult{}, err
		}
		_, entry, err := s.assignNextOutlookMailbox(ctx, tx, userID, r)
		if errors.Is(err, ErrOutlookMailboxEmpty) {
			result.Shortage = len(pending) - i
			break
		}
		if err != nil {
			return OutlookMailboxBatchResult{}, err
		}
		updates[id] = entry
	}
	if err := tx.Commit(); err != nil {
		return OutlookMailboxBatchResult{}, err
	}
	s.search.put(updates)
	result.Assigned = len(updates)
	return result, nil
}
