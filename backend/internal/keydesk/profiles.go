package keydesk

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

// localLoginStatus runs under the client's lock. Resolve the binding inside the
// unlocked replica, never from a profile ID supplied by the webview. The two
// flags are display-only and must not enter edits, exports or the sync journal.
func (c *Client) localLoginStatus(id string) (string, error) {
	if c.status.State == "recovery" || c.v.get("recovery") != "" {
		return "", errSession
	}
	recordID, err := strconv.ParseInt(id, 10, 64)
	if err != nil || recordID <= 0 || strconv.FormatInt(recordID, 10) != id {
		return "", store.ErrInvalid
	}
	var profile, username string
	err = c.v.db.QueryRowContext(c.ctx, `SELECT l.profile, r.username
		FROM desk_links l JOIN record r ON r.id=l.id
		JOIN desktop_head h ON h.kind='record' AND h.id=? AND h.uid=l.uid
		WHERE l.id=? AND r.deleted_at IS NULL AND NOT EXISTS (
			SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op)
			WHERE p.kind='record' AND p.id=h.id)`, id, recordID).Scan(&profile, &username)
	if errors.Is(err, sql.ErrNoRows) {
		return "{}", nil
	}
	if err != nil {
		return "", err
	}
	local, err := keypouch.ReadLocalGPTCredential(c.installation, profile)
	if err != nil {
		return "", errors.New("无法核对本机实例的保存状态")
	}
	if local == nil || !local.LoginSecretsPending || local.RecordID != recordID ||
		local.Site != c.site || !strings.EqualFold(local.Email, username) {
		return "{}", nil
	}
	return encode(map[string]bool{
		"hasPassword": local.Password != "",
		"hasTOTP":     strings.TrimSpace(local.TOTPSecret) != "",
	}), nil
}

// A batch belongs to the unlocked vault that created it. Removing its token
// also rejects requests still in transit from the webview.
type openBatch struct {
	ctx    context.Context
	cancel context.CancelFunc
}

func (c *Client) BeginOpenBatch(withValues func(context.Context) context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.v == nil || c.status.Initializing || c.status.State == "recovery" {
		return "", errSession
	}
	if c.openBatches == nil {
		c.openBatches = make(map[string]openBatch)
	}
	id := newID()
	ctx, cancel := context.WithCancel(c.ctx)
	if withValues != nil {
		ctx = withValues(ctx)
	}
	c.openBatches[id] = openBatch{ctx, cancel}
	return id, nil
}

func (c *Client) OpenBatchContext(id string) context.Context {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.openBatches[id].ctx
}

func (c *Client) CancelOpenBatch(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if batch, ok := c.openBatches[id]; ok {
		delete(c.openBatches, id)
		batch.cancel()
	}
}

type Profile struct {
	ID, GroupID                                 int64
	UID, Site, Email, GroupName                 string
	Password, TOTPSecret, RawInfo               string
	OutlookEmail, OutlookPassword, EmailCodeURL string
	Deleted, Conflict, SyncConflict             bool
}

func (c *Client) Profile(id int64) (p Profile, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v := c.v
	if v == nil || c.status.Initializing || c.status.State == "recovery" {
		return p, errSession
	}
	r, err := v.st.GetRecord(c.ctx, id, true)
	if err != nil {
		return p, err
	}
	p.ID, p.Site, p.GroupID, p.Email, p.Deleted = id, c.site, r.GroupID, r.Username, r.DeletedAt != nil
	if r.Password != nil {
		p.Password = *r.Password
	}
	if r.TOTPSecret != nil {
		p.TOTPSecret = *r.TOTPSecret
	}
	for _, f := range v.st.ListFields(true) {
		if f.Role == store.RawInfoRole {
			p.RawInfo, _ = r.Fields[strconv.FormatInt(f.ID, 10)].(string)
		}
	}
	var bindingConflict bool
	err = v.db.QueryRow(`SELECT h.uid,g.name,
 EXISTS(SELECT 1 FROM desk_links WHERE id=? AND uid<>h.uid),
 EXISTS(SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op) WHERE p.kind='record' AND p.id=h.id)
 FROM desktop_head h,grp g WHERE h.kind='record' AND h.id=? AND g.id=?`, id, fmt.Sprint(id), p.GroupID).Scan(&p.UID, &p.GroupName, &bindingConflict, &p.SyncConflict)
	// Either conflict blocks credential handoff. Only sync conflicts are resolved in the sync center.
	p.Conflict = bindingConflict || p.SyncConflict
	if err == nil && !p.Conflict {
		p.OutlookEmail, p.OutlookPassword, p.EmailCodeURL, err = v.st.DesktopMailbox(c.ctx, id, r.Version)
	}
	return p, err
}
func (c *Client) Links() (map[int64]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.v == nil || c.status.Initializing || c.status.State == "recovery" {
		return nil, errSession
	}
	rows, err := c.v.db.Query("SELECT id,profile FROM desk_links")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var id int64
		var profile string
		if err = rows.Scan(&id, &profile); err != nil {
			return nil, err
		}
		out[id] = profile
	}
	return out, rows.Err()
}
func (c *Client) Bind(id int64, uid, profile string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	v := c.v
	if v == nil || c.status.Initializing || c.status.State == "recovery" {
		return errSession
	}
	tx, err := v.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var valid bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM desktop_head WHERE kind='record' AND id=? AND uid=?)", fmt.Sprint(id), uid).Scan(&valid); err != nil || !valid {
		return store.ErrConflict
	}
	var same bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM desk_links WHERE id=? AND uid=? AND profile=?)", id, uid, profile).Scan(&same); err != nil || same {
		return err
	}
	if _, err = tx.Exec("INSERT INTO desk_links VALUES(?,?,?)", id, uid, profile); err != nil {
		return err
	}
	if err = v.event(c.ctx, tx, map[string]string{"type": "binding", "entity": fmt.Sprint(id), "uid": uid, "profile": profile}); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	c.report()
	c.signal()
	return nil
}
