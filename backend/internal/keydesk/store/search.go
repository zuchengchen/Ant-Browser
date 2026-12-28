// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"sort"
	"strings"
	"sync"
	"unicode"
)

// The bundled SQLite (3.33) has no trigram tokenizer, so substring search is built on
// FTS5 with tokens generated here: every character is encoded as 4 base-36 chars and
// every character bigram as 8, all in one indexed column (the lengths keep the two
// kinds distinct). A query term matches a record when the index holds all of the term's
// bigrams (or its single character) — a cheap AND query on a detail=none index — and
// the term occurs verbatim in the record's normalized text, kept in record_search. The
// text separates values with valueSep, so a term can never match across two values.

const b36 = "0123456789abcdefghijklmnopqrstuvwxyz"

const valueSep = "\x1f"

const deletedGroupSearchMigration = "-- v40: index the deleted group name"

func (s *Store) migrateDeletedGroupSearch(ctx context.Context, tx *sql.Tx) error {
	s.recordColumns = rawColsBeforeLoggedIn
	if err := s.fields.load(ctx, tx); err != nil {
		return err
	}
	_, err := s.reindexWhere(ctx, tx, `r.deleted_at IS NOT NULL`)
	return err
}

func encRune(sb *strings.Builder, r rune) {
	n := int(r)
	var buf [4]byte
	for i := 3; i >= 0; i-- {
		buf[i] = b36[n%36]
		n /= 36
	}
	sb.Write(buf[:])
}

func normRunes(s string) []rune {
	s = strings.ToLower(s)
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			continue
		}
		out = append(out, r)
	}
	return out
}

// searchTokens builds the FTS token column and the normalized text for a set of
// searchable values. Tokens are deduplicated (a detail=none index ignores repeats).
func searchTokens(values []string) (tok, txt string) {
	var tb, t strings.Builder
	seen := map[string]bool{}
	add := func(s string) {
		if !seen[s] {
			seen[s] = true
			tb.WriteString(s)
			tb.WriteByte(' ')
		}
	}
	t.WriteString(valueSep)
	for _, v := range values {
		rs := normRunes(v)
		if len(rs) == 0 {
			continue
		}
		for i, r := range rs {
			var sb strings.Builder
			encRune(&sb, r)
			add(sb.String())
			if i+1 < len(rs) {
				encRune(&sb, rs[i+1])
				add(sb.String())
			}
		}
		t.WriteString(string(rs))
		t.WriteString(valueSep)
	}
	return tb.String(), t.String()
}

// tokensFromText regenerates the token column from a stored txt value; the contentless
// FTS table needs the original tokens to delete an entry.
func tokensFromText(txt string) string {
	var values []string
	for _, v := range strings.Split(txt, valueSep) {
		if v != "" {
			values = append(values, v)
		}
	}
	tok, _ := searchTokens(values)
	return tok
}

// searchQuery converts a user query into an FTS5 MATCH expression plus the normalized
// terms that must each occur in the txt column. Whitespace separates terms that must
// all match. expr is "" when the query has no searchable characters.
func searchQuery(q string) (expr string, needles []string) {
	var parts []string
	seen := map[string]bool{}
	add := func(tok string) {
		if !seen[tok] {
			seen[tok] = true
			parts = append(parts, `"`+tok+`"`)
		}
	}
	for _, term := range strings.Fields(q) {
		rs := normRunes(term)
		if len(rs) == 0 {
			continue
		}
		needles = append(needles, string(rs))
		if len(rs) == 1 {
			var sb strings.Builder
			encRune(&sb, rs[0])
			add(sb.String())
			continue
		}
		for i := 0; i+1 < len(rs); i++ {
			var sb strings.Builder
			encRune(&sb, rs[i])
			encRune(&sb, rs[i+1])
			add(sb.String())
		}
	}
	return strings.Join(parts, " AND "), needles
}

// searchEntry mirrors one record_search row in memory.
type searchEntry struct {
	groupID   int64
	creatorID int64
	deleted   bool
	createdAt string
	updatedAt string
	userKey   string // lower-cased username, for sorting
	txt       string
}

// searchCache keeps record_search in memory so that substring verification, filtering,
// counting and sorting of FTS candidates never re-read (and re-decrypt) database pages.
// It is loaded at startup and updated only after the writing transaction commits.
type searchCache struct {
	mu sync.RWMutex
	m  map[int64]searchEntry
}

func (c *searchCache) load(ctx context.Context, q queryer) error {
	rows, err := q.QueryContext(ctx, `SELECT s.id, s.group_id, coalesce(r.created_by, 0), s.deleted,
		s.created_at, s.updated_at, s.username, s.txt FROM record_search s JOIN record r ON r.id = s.id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	m := map[int64]searchEntry{}
	for rows.Next() {
		var id int64
		var e searchEntry
		if err := rows.Scan(&id, &e.groupID, &e.creatorID, &e.deleted, &e.createdAt, &e.updatedAt, &e.userKey, &e.txt); err != nil {
			return err
		}
		e.userKey = strings.ToLower(e.userKey)
		m[id] = e
	}
	if err := rows.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	c.m = m
	c.mu.Unlock()
	return nil
}

func (c *searchCache) put(updates map[int64]searchEntry) {
	if len(updates) == 0 {
		return
	}
	c.mu.Lock()
	for id, e := range updates {
		c.m[id] = e
	}
	c.mu.Unlock()
}

// filter returns the candidates that satisfy every needle and the group/creator/deleted
// filter, sorted by sortCol ("id", "updated_at", "created_at" or "username"; "" = unsorted).
func (c *searchCache) filter(cands []int64, needles []string, groupID, creatorID int64, deleted, includeDeleted bool, sortCol string, desc bool) []int64 {
	type hit struct {
		id  int64
		key string
	}
	c.mu.RLock()
	hits := make([]hit, 0, len(cands))
	for _, id := range cands {
		e, ok := c.m[id]
		if !ok || (!includeDeleted && e.deleted != deleted) || (groupID > 0 && e.groupID != groupID) || (creatorID > 0 && e.creatorID != creatorID) {
			continue
		}
		match := true
		for _, n := range needles {
			if !strings.Contains(e.txt, n) {
				match = false
				break
			}
		}
		if !match {
			continue
		}
		var key string
		switch sortCol {
		case "updated_at":
			key = e.updatedAt
		case "created_at":
			key = e.createdAt
		case "username":
			key = e.userKey
		}
		hits = append(hits, hit{id, key})
	}
	c.mu.RUnlock()
	if sortCol != "" {
		sort.Slice(hits, func(i, j int) bool {
			a, b := hits[i], hits[j]
			if a.key != b.key {
				return (a.key < b.key) != desc
			}
			return (a.id < b.id) != desc
		})
	}
	ids := make([]int64, len(hits))
	for i, h := range hits {
		ids[i] = h.id
	}
	return ids
}
