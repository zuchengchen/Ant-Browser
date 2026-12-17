package keydesk

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"unicode/utf8"

	"ant-chrome/backend/internal/keydesk/auth"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

const initLegacyLogin = `
CREATE TABLE IF NOT EXISTS desk_legacy_login(
 token TEXT PRIMARY KEY, record_id INTEGER NOT NULL, at TEXT NOT NULL, actor INTEGER NOT NULL,
 device TEXT NOT NULL, body TEXT NOT NULL
);`

var errLegacyLogin = errors.New("旧版实例凭据或账号已变化，请重新核对")
var errLegacyCache = errors.New("账号库和处理历史已保存，实例凭据刷新失败。请在同步中心重试")

type legacyLogin struct {
	id, version         int64
	uid, profile, email string
	password, totp      string
}

type legacyLoginAudit struct {
	Before, Cached, After store.DesktopRow
	Choices               map[string]string
	Version               int64
}

// Query by the current replica's stable record identity and its unique
// instance binding. A cached numeric ID or email by itself grants no access.
func (c *Client) legacyBindings(ctx context.Context, id int64) ([]legacyLogin, error) {
	rows, err := c.v.db.QueryContext(ctx, `
		SELECT r.id,r.version,l.uid,l.profile,r.username,r.password,r.totp_secret
		FROM desk_links l JOIN record r ON r.id=l.id
		JOIN desktop_head h ON h.kind='record' AND h.id=CAST(r.id AS TEXT) AND h.uid=l.uid
		WHERE (?=0 OR r.id=?) AND r.deleted_at IS NULL AND length(l.uid)=32 AND l.profile<>''
		AND NOT EXISTS(SELECT 1 FROM desk_links WHERE profile=l.profile AND id<>l.id)
		AND NOT EXISTS(SELECT 1 FROM desk_pending p JOIN desk_conflict d USING(op)
			WHERE p.kind='record' AND p.id=h.id)
		ORDER BY r.id`, id, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []legacyLogin
	for rows.Next() {
		var record legacyLogin
		if err := rows.Scan(&record.id, &record.version, &record.uid, &record.profile, &record.email, &record.password, &record.totp); err != nil {
			return nil, err
		}
		result = append(result, record)
	}
	return result, rows.Err()
}

func (c *Client) legacyCache(record legacyLogin) (*keypouch.LocalGPTCredential, error) {
	saved, err := keypouch.ReadLocalGPTCredential(c.installation, record.profile)
	if err != nil || saved == nil {
		return nil, err
	}
	if !saved.LoginSecretsPending || saved.Site != c.site || saved.RecordID != record.id || !strings.EqualFold(saved.Email, record.email) {
		return nil, nil
	}
	return saved, nil
}

func (c *Client) legacyToken(record legacyLogin, parts ...any) string {
	mac := hmac.New(sha256.New, c.v.keys.Key)
	mac.Write([]byte("ant-legacy-login-v1\x00"))
	mac.Write([]byte(encode([]any{c.v.cursor.Database, c.v.cursor.Generation, record.uid, record.profile, record.email, parts})))
	return hex.EncodeToString(mac.Sum(nil)[:16])
}

func legacyRows(record legacyLogin, saved *keypouch.LocalGPTCredential) (store.DesktopRow, store.DesktopRow, []string) {
	before := store.DesktopRow{}
	cached := store.DesktopRow{}
	fields := []string{}
	if saved.Password != "" && saved.Password != record.password {
		before["password"], cached["password"] = record.password, saved.Password
		fields = append(fields, "password")
	}
	if saved.TOTPSecret != "" && saved.TOTPSecret != record.totp {
		before["totp_secret"], cached["totp_secret"] = record.totp, saved.TOTPSecret
		fields = append(fields, "totp_secret")
	}
	return before, cached, fields
}

func (c *Client) legacyLoginConflicts(ctx context.Context) ([]map[string]any, error) {
	records, err := c.legacyBindings(ctx, 0)
	if err != nil {
		return nil, err
	}
	items := []map[string]any{}
	for _, record := range records {
		saved, err := c.legacyCache(record)
		if err != nil {
			return nil, errors.New("无法读取本机实例的待传凭据，请检查本机存储")
		}
		if saved == nil {
			continue
		}
		before, cached, fields := legacyRows(record, saved)
		token := c.legacyToken(record, saved.Password, saved.TOTPSecret)
		var reviewed bool
		if err := c.v.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM desk_legacy_login WHERE token=?)", token).Scan(&reviewed); err != nil {
			return nil, err
		}
		if len(fields) == 0 || reviewed {
			// This also recovers a completed review if updating the protected
			// instance file failed after the database committed.
			next := *saved
			next.Password, next.TOTPSecret, next.LoginSecretsPending = record.password, record.totp, false
			if err := keypouch.ReconcileLocalGPTCredential(c.installation, record.profile, *saved, next, func() error { return nil }); err != nil {
				return nil, errLegacyCache
			}
			c.change("record", "legacy_login_cache", record.id)
			continue
		}
		revision := c.legacyToken(record, token, record.version, record.password, record.totp)
		items = append(items, map[string]any{
			"id":     "legacy:" + strconv.FormatInt(record.id, 10) + ":" + revision,
			"entity": strconv.FormatInt(record.id, 10), "kind": "record", "action": "conflict",
			"source": "legacyLogin", "local": cached, "remote": before, "fields": fields,
			"reason": "旧版实例凭据与当前账号库不同，请核对要保存的字段。",
		})
	}
	return items, nil
}

func (c *Client) resolveLegacyLogin(ctx context.Context, p params) error {
	id, revision, ok := strings.Cut(strings.TrimPrefix(p.ID, "legacy:"), ":")
	recordID, err := strconv.ParseInt(id, 10, 64)
	if !ok || err != nil || recordID <= 0 || len(revision) != 32 {
		return store.ErrInvalid
	}
	records, err := c.legacyBindings(ctx, recordID)
	if err != nil {
		return err
	}
	if len(records) != 1 {
		return errLegacyLogin
	}
	record := records[0]
	saved, err := c.legacyCache(record)
	if err != nil {
		return err
	}
	if saved == nil {
		return errLegacyLogin
	}
	token := c.legacyToken(record, saved.Password, saved.TOTPSecret)
	expected := c.legacyToken(record, token, record.version, record.password, record.totp)
	if !hmac.Equal([]byte(revision), []byte(expected)) {
		return errLegacyLogin
	}
	before, cached, fields := legacyRows(record, saved)
	if len(fields) == 0 || len(fields) != len(p.Choices) {
		return errLegacyLogin
	}
	after := store.DesktopRow{}
	next := *saved
	next.Password, next.TOTPSecret, next.LoginSecretsPending = record.password, record.totp, false
	for _, field := range fields {
		switch p.Choices[field] {
		case "remote":
			after[field] = before[field]
		case "local":
			after[field] = cached[field]
			if field == "password" {
				n := utf8.RuneCountInString(saved.Password)
				if n < 8 || n > 256 || strings.TrimSpace(saved.Password) == "" || strings.ContainsAny(saved.Password, "\x00\r\n") {
					return store.ErrInvalid
				}
				next.Password = saved.Password
			} else {
				if !auth.IsCompleteSecret(saved.TOTPSecret) {
					return store.ErrInvalid
				}
				next.TOTPSecret = saved.TOTPSecret
			}
		default:
			return store.ErrInvalid
		}
	}
	changed := next.Password != record.password || next.TOTPSecret != record.totp
	audit := legacyLoginAudit{Before: before, Cached: cached, After: after, Choices: p.Choices, Version: record.version}
	var committed bool
	err = keypouch.ReconcileLocalGPTCredential(c.installation, record.profile, *saved, next, func() error {
		if changed {
			if err := c.v.beginLocalWrite(false); err != nil {
				return err
			}
			defer c.v.db.Exec(resetContext)
		}
		err := c.v.st.ReviewDesktopLogin(ctx, c.v.user.ID, record.id, record.version, next.Password, next.TOTPSecret,
			store.DesktopLoginReview{Token: token, Device: c.v.device, Body: encode(audit)})
		committed = err == nil
		return err
	})
	if committed {
		c.change("record", "legacy_login", record.id)
		if changed {
			c.signal()
		}
		if err != nil {
			return errLegacyCache
		}
	}
	return err
}

func (v *vault) legacyLoginSnapshot(ctx context.Context, ref string) (snapshot, error) {
	s := snapshot{item: item{ID: ref, Kind: "record", Action: "legacy_login"}}
	var data string
	if err := v.db.QueryRowContext(ctx, `SELECT record_id,at,coalesce(u.username,''),device,body
		FROM desk_legacy_login l LEFT JOIN users u ON u.id=l.actor WHERE token=?`, ref[2:]).
		Scan(&s.Entity, &s.At, &s.User, &s.Device, &data); err != nil {
		return s, err
	}
	var audit legacyLoginAudit
	if err := json.Unmarshal([]byte(data), &audit); err != nil {
		return s, err
	}
	s.Before, s.Cached, s.After = audit.Before, audit.Cached, audit.After
	return s, nil
}
