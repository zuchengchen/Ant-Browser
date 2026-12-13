// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"time"
)

type APITestStatus string

const (
	APIAvailable     APITestStatus = "available"
	APIInvalidKey    APITestStatus = "invalid_key"
	APIPermission    APITestStatus = "permission_denied"
	APIQuota         APITestStatus = "quota_exceeded"
	APIRateLimited   APITestStatus = "rate_limited"
	APINetworkError  APITestStatus = "network_error"
	APIProviderError APITestStatus = "provider_error"
)

type APITestResult struct {
	FieldID  int64         `json:"field_id"`
	Status   APITestStatus `json:"status"`
	TestedAt string        `json:"tested_at"`
}

// A receipt lets an editor retain a server-tested result across draft recovery.
// Its proof binds the result to the exact credential without storing another copy.
type APITestReceipt struct {
	APITestResult
	Proof string `json:"proof"`
}

// Fixed-width UTC timestamps sort chronologically in SQLite, including subsecond retries.
const apiTestTimeFormat = "2006-01-02T15:04:05.000000000Z"

func NewAPITestResult(fieldID int64, status APITestStatus) APITestResult {
	return APITestResult{FieldID: fieldID, Status: status, TestedAt: time.Now().UTC().Format(apiTestTimeFormat)}
}

func (s *Store) APITestFieldEnabled(id int64) bool {
	f, ok := s.fields.get(id)
	return ok && isOfficialAPIField(f)
}

func isOfficialAPIField(f Field) bool {
	return !f.Archived && f.Type == FieldSecret && f.Role == "official_api_key"
}

func (s *Store) apiTestValue(fieldID int64, fields map[string]any) string {
	if !s.APITestFieldEnabled(fieldID) {
		return ""
	}
	key, _ := fields[strconv.FormatInt(fieldID, 10)].(string)
	return key
}

var ErrAPIKeyChanged = errors.New("API 密钥或字段已更改，请重新测试")

// APIKeyForTest takes a short snapshot. No database lock is held during the provider call.
func (s *Store) APIKeyForTest(ctx context.Context, recordID, fieldID, version int64, deleted bool) (string, error) {
	r, err := s.getRaw(ctx, s.db, recordID)
	if err != nil {
		return "", err
	}
	if r.deletedAt.Valid != deleted {
		return "", ErrNotFound
	}
	if version != 0 && version != r.version {
		return "", ErrAPIKeyChanged
	}
	key := s.apiTestValue(fieldID, r.fields)
	if key == "" {
		return "", invalid("当前 API 字段没有可测试的密钥")
	}
	return key, nil
}

func (s *Store) apiTestProof(userID, recordID int64, key string, result APITestResult) []byte {
	mac := hmac.New(sha256.New, s.key)
	fmt.Fprintf(mac, "keymemo/api-test/v1\x00%d\x00%d\x00%d\x00%q\x00%q\x00", userID, recordID, result.FieldID, result.Status, result.TestedAt)
	mac.Write([]byte(key))
	return mac.Sum(nil)
}

func (s *Store) APITestReceipt(userID, recordID int64, key string, result APITestResult) APITestReceipt {
	return APITestReceipt{APITestResult: result, Proof: hex.EncodeToString(s.apiTestProof(userID, recordID, key, result))}
}

func (s *Store) verifyAPITest(receipt *APITestReceipt, userID, recordID int64, fields map[string]any) error {
	if receipt == nil {
		return nil
	}
	key := s.apiTestValue(receipt.FieldID, fields)
	proof, err := hex.DecodeString(receipt.Proof)
	if key == "" || err != nil || !hmac.Equal(proof, s.apiTestProof(userID, recordID, key, receipt.APITestResult)) {
		return ErrAPIKeyChanged
	}
	return nil
}

func writeAPITest(ctx context.Context, q queryer, recordID int64, result APITestResult) error {
	_, err := q.ExecContext(ctx, `INSERT INTO record_api_test (record_id, field_id, status, tested_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(record_id) DO UPDATE SET field_id = excluded.field_id, status = excluded.status, tested_at = excluded.tested_at
		WHERE excluded.tested_at >= record_api_test.tested_at`, recordID, result.FieldID, result.Status, result.TestedAt)
	return err
}

// LoadAPITest attaches a result only if it matches the credential in this detail response.
func (s *Store) LoadAPITest(ctx context.Context, rec *Record) error {
	rec.APITest = nil
	var fieldID int64
	for _, f := range s.fields.all() {
		if isOfficialAPIField(f) {
			fieldID = f.ID
			break
		}
	}
	key, _ := rec.Fields[strconv.FormatInt(fieldID, 10)].(string)
	if key == "" {
		return nil
	}
	var test APITestResult
	err := s.db.QueryRowContext(ctx, `SELECT t.field_id, t.status, t.tested_at FROM record_api_test t
		JOIN record r ON r.id = t.record_id WHERE t.record_id = ? AND t.field_id = ?
		AND json_extract(r.fields, '$."' || t.field_id || '"') = ?`, rec.ID, fieldID, key).
		Scan(&test.FieldID, &test.Status, &test.TestedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	rec.APITest = &test
	return nil
}

// SaveAPITest compares again under the same writer lock as record and field edits.
func (s *Store) SaveAPITest(ctx context.Context, recordID int64, key string, result APITestResult, deleted bool) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	current, err := s.APIKeyForTest(ctx, recordID, result.FieldID, 0, deleted)
	if errors.Is(err, ErrInvalid) || err == nil && current != key {
		return ErrAPIKeyChanged
	}
	if err != nil {
		return err
	}
	return writeAPITest(ctx, s.db, recordID, result)
}
