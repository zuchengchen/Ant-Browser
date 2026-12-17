package keydesk

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"unicode/utf8"

	"ant-chrome/backend/internal/keydesk/auth"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

// LoginReceipt never crosses the Wails bridge. The durable desktop operation
// outlives this short wait for a server confirmation.
type LoginReceipt struct {
	client                   *Client
	epoch                    uint64
	round                    <-chan struct{}
	id, uid, profile, email  string
	password, totp           string
	localPassword, localTOTP string
	Pending                  bool
	UID                      string
	Version                  int64
}

// SaveBoundLogin uses the same journal as a manual edit. A nil receipt and
// nil error means there is no desktop binding.
func (c *Client) SaveBoundLogin(ctx context.Context, profile string, previous keypouch.LocalGPTCredential, password, totp string) (*LoginReceipt, error) {
	return c.SaveBoundLoginAt(ctx, profile, previous, password, totp, "", 0)
}

// SaveBoundLoginAt also checks the revision observed before changing the external credential.
func (c *Client) SaveBoundLoginAt(ctx context.Context, profile string, previous keypouch.LocalGPTCredential, password, totp, uid string, version int64) (*LoginReceipt, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	receipt, r, err := c.boundLogin(ctx, profile, previous)
	if err != nil || receipt == nil {
		return nil, err
	}
	totp = strings.TrimSpace(totp)
	if uid != "" && (uid != receipt.UID || version <= 0 ||
		version != receipt.Version && !(version == receipt.Version-1 &&
			(password == "" || *r.Password == password) && (totp == "" || *r.TOTPSecret == totp))) {
		return nil, store.ErrConflict
	}
	v := c.v
	length := utf8.RuneCountInString(password)
	if previous.Validate() != nil || password == "" && totp == "" ||
		password != "" && (length < 8 || length > 256 || strings.TrimSpace(password) == "" ||
			!utf8.ValidString(password) || strings.ContainsAny(password, "\x00\r\n")) ||
		totp != "" && !auth.IsCompleteSecret(totp) {
		return nil, store.ErrInvalid
	}
	// A late plugin result must not overwrite a newer manual edit. Omitted
	// fields come from the record, never from a potentially stale cache.
	nextPassword, nextTOTP := *r.Password, *r.TOTPSecret
	// Never discard a previously queued paired-device change to a field
	// this submission omitted.
	if previous.LoginSecretsPending && (previous.Password != "" && previous.Password != nextPassword ||
		previous.TOTPSecret != "" && previous.TOTPSecret != nextTOTP) {
		return nil, store.ErrConflict
	}
	if password != "" {
		if nextPassword != password && nextPassword != previous.Password {
			return nil, store.ErrConflict
		}
		nextPassword = password
	}
	if totp != "" {
		if nextTOTP != totp && nextTOTP != previous.TOTPSecret {
			return nil, store.ErrConflict
		}
		nextTOTP = totp
	}
	changed := nextPassword != *r.Password || nextTOTP != *r.TOTPSecret
	if changed {
		if err = v.beginLocalWrite(false); err != nil {
			return nil, err
		}
		defer v.db.Exec(resetContext)
		if err = v.st.UpdateDesktopLogin(ctx, v.user.ID, r.ID, r.Version, nextPassword, nextTOTP); err != nil {
			return nil, err
		}
		receipt.Version++
		c.change("record", "ant_sync", r.ID)
		c.report()
	}
	receipt.password, receipt.totp = password, totp
	receipt.localPassword, receipt.localTOTP = nextPassword, nextTOTP
	pending, err := receipt.hasPending(ctx, v)
	if err != nil && !changed {
		return nil, err
	}
	receipt.Pending = changed || pending
	if receipt.Pending && c.status.State != "paused" && c.status.State != "offline" {
		if c.loginSync == nil {
			c.loginSync = make(chan struct{})
		}
		receipt.round = c.loginSync
	}
	if changed {
		c.signal()
	}
	return receipt, nil
}

// LocalCredentials returns the committed values, including fields omitted by
// the extension. Refresh instance snapshots from this result.
func (s *LoginReceipt) LocalCredentials() (string, string) {
	return s.localPassword, s.localTOTP
}

// CheckBoundLogin verifies the desktop identity without waking the sync loop.
// With expected credentials it also verifies the previously saved local values.
func (c *Client) CheckBoundLogin(ctx context.Context, profile string, current keypouch.LocalGPTCredential, password, totp string) (*LoginReceipt, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	receipt, record, err := c.boundLogin(ctx, profile, current)
	if err != nil || receipt == nil {
		return nil, err
	}
	if current.LoginSecretsPending || *record.Password != current.Password ||
		*record.TOTPSecret != current.TOTPSecret || password != "" && *record.Password != password ||
		totp != "" && *record.TOTPSecret != strings.TrimSpace(totp) {
		return nil, store.ErrConflict
	}
	receipt.Pending, err = receipt.hasPending(ctx, c.v)
	return receipt, err
}

func (s *LoginReceipt) hasPending(ctx context.Context, v *vault) (bool, error) {
	var pending bool
	err := v.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desk_pending
		WHERE kind='record' AND id=? AND uid=?)`, s.id, s.uid).Scan(&pending)
	return pending, err
}

func (c *Client) boundLogin(ctx context.Context, profile string, previous keypouch.LocalGPTCredential) (*LoginReceipt, *store.Record, error) {
	v := c.v
	if c.ctx.Err() != nil || previous.Site != c.site {
		return nil, nil, errSession
	}
	if v == nil {
		return nil, nil, nil
	}
	if c.status.Initializing || c.status.State == "recovery" || v.get("recovery") != "" || v.cursor.Database == "" {
		return nil, nil, errSession
	}
	id := strconv.FormatInt(previous.RecordID, 10)
	var uid, bound string
	err := v.db.QueryRowContext(ctx, "SELECT uid,profile FROM desk_links WHERE id=?", previous.RecordID).Scan(&uid, &bound)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if bound != profile || profile == "" || uid == "" {
		return nil, nil, store.ErrConflict
	}
	var valid bool
	if err = v.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desktop_head h WHERE h.kind='record'
		AND h.id=? AND h.uid=? AND NOT EXISTS(SELECT 1 FROM desk_links WHERE profile=? AND id<>?)
		AND NOT EXISTS(SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op)
			WHERE p.kind='record' AND p.id=h.id))`, id, uid, profile, previous.RecordID).Scan(&valid); err != nil {
		return nil, nil, err
	}
	if !valid {
		return nil, nil, store.ErrConflict
	}
	r, err := v.st.GetRecord(ctx, previous.RecordID, true)
	if err != nil {
		return nil, nil, err
	}
	if r.DeletedAt != nil || r.Password == nil || r.TOTPSecret == nil || !strings.EqualFold(r.Username, previous.Email) {
		return nil, nil, store.ErrConflict
	}
	return &LoginReceipt{client: c, epoch: c.epoch, id: id, uid: uid, profile: profile, email: r.Username, UID: uid, Version: r.Version}, &r, nil
}

// Confirmed requires a fresh server snapshot of this same account and the
// submitted fields. A cleared queue alone could also mean conflict resolution.
func (s *LoginReceipt) Confirmed(ctx context.Context) bool {
	if s.round == nil {
		return false
	}
	c := s.client
	select {
	case <-ctx.Done():
		return false
	case <-c.ctx.Done():
		return false
	case <-s.round:
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.v == nil || c.epoch != s.epoch || c.status.State != "online" {
		return false
	}
	var ok bool
	err := c.v.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desk_remote d
		JOIN desk_links l ON l.uid=d.uid AND l.id=CAST(d.id AS INTEGER)
		WHERE d.kind='record' AND d.id=? AND d.uid=? AND l.profile=?
		AND NOT EXISTS(SELECT 1 FROM desk_pending p WHERE p.kind=d.kind AND p.id=d.id)
		AND json_extract(d.data,'$.deleted_at') IS NULL AND json_extract(d.data,'$.username')=?
		AND (?='' OR json_extract(d.data,'$.password')=?)
		AND (?='' OR json_extract(d.data,'$.totp_secret')=?))`,
		s.id, s.uid, s.profile, s.email, s.password, s.password, s.totp, s.totp).Scan(&ok)
	return err == nil && ok
}
