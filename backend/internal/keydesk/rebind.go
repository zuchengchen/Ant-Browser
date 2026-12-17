package keydesk

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"

	"ant-chrome/backend/internal/keydesk/store"
)

// Only a failure to establish a connection is evidence for continuing an
// offline rebind. A lost acknowledgement or a server error is indeterminate.
var errDialOffline = fmt.Errorf("%w: 未建立连接", errOffline)

func desktopConnectionError(err error) error {
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "dial" {
		return errDialOffline
	}
	return errOffline
}

type RebindReceipt struct {
	client                  *Client
	epoch                   uint64
	round                   <-chan struct{}
	id, uid, profile, email string
	Pending                 bool
	UID                     string
	Version                 int64
}

// SaveBoundRebind commits the new username and the desktop operation together.
// A nil receipt and nil error mean this device has no desktop binding.
func (c *Client) SaveBoundRebind(ctx context.Context, site string, recordID int64, profile, from, to string) (*RebindReceipt, error) {
	return c.SaveBoundRebindAt(ctx, site, recordID, profile, from, to, "", 0)
}

// SaveBoundRebindAt validates the record revision seen before the website change.
func (c *Client) SaveBoundRebindAt(ctx context.Context, site string, recordID int64, profile, from, to, uid string, version int64) (*RebindReceipt, error) {
	return c.boundRebind(ctx, site, recordID, profile, from, to, uid, version, true)
}

// CheckBoundRebind validates an existing local binding without editing or
// waking sync. Pass the required current email as both from and to to recheck a save.
func (c *Client) CheckBoundRebind(ctx context.Context, site string, recordID int64, profile, from, to, uid string, version int64) (*RebindReceipt, error) {
	return c.boundRebind(ctx, site, recordID, profile, from, to, uid, version, false)
}

func (c *Client) boundRebind(ctx context.Context, site string, recordID int64, profile, from, to, expectedUID string, version int64, save bool) (*RebindReceipt, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v := c.v
	if c.ctx.Err() != nil || c.site != site || c.status.Initializing || c.status.State == "recovery" {
		return nil, errSession
	}
	if v == nil {
		if c.status.State == "signed_out" {
			return nil, nil
		}
		return nil, errSession
	}
	if v.get("recovery") != "" || v.cursor.Database == "" {
		return nil, errSession
	}
	id := strconv.FormatInt(recordID, 10)
	var uid, bound string
	err := v.db.QueryRowContext(ctx, "SELECT uid,profile FROM desk_links WHERE id=? OR profile=? ORDER BY id=? DESC LIMIT 1", recordID, profile, recordID).Scan(&uid, &bound)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if bound != profile || profile == "" || uid == "" || expectedUID != "" && uid != expectedUID || from == "" || to == "" {
		return nil, store.ErrConflict
	}
	receipt := &RebindReceipt{client: c, epoch: c.epoch, id: id, uid: uid, profile: profile, email: to, UID: uid}
	if !receipt.bound(ctx, v) {
		return nil, store.ErrConflict
	}
	r, err := v.st.GetRecord(ctx, recordID, false)
	if err != nil {
		return nil, err
	}
	mailbox, _, _, err := v.st.DesktopMailbox(ctx, recordID, r.Version)
	if err != nil {
		return nil, err
	}
	if r.DeletedAt != nil || mailbox != "" && !strings.EqualFold(mailbox, to) {
		return nil, store.ErrConflict
	}
	if !strings.EqualFold(r.Username, from) && !strings.EqualFold(r.Username, to) {
		return nil, store.ErrConflict
	}
	changed := !strings.EqualFold(r.Username, to)
	if version < 0 || version > 0 && (expectedUID == "" || version != r.Version && (changed || version != r.Version-1)) {
		return nil, store.ErrConflict
	}
	receipt.Version = r.Version
	if err := v.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desk_pending
		WHERE kind='record' AND id=? AND uid=?)`, id, uid).Scan(&receipt.Pending); err != nil {
		return nil, err
	}
	if !save {
		return receipt, nil
	}
	if changed {
		// As with the paired endpoint, a different record may own the same
		// address. Only the verified UID above is ever eligible for editing.
		if err = v.beginLocalWrite(true); err != nil {
			return nil, err
		}
		defer v.db.Exec(resetContext)
		if err = v.st.UpdateDesktopRebind(ctx, v.user.ID, recordID, r.Version, uid, from, to); err != nil {
			return nil, err
		}
		receipt.Pending = true
		receipt.Version++
		c.change("record", "ant_sync", recordID)
		c.report()
	}
	if receipt.Pending && c.status.State != "paused" {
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

func (s *RebindReceipt) bound(ctx context.Context, v *vault) bool {
	var valid bool
	err := v.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM desktop_head h
		JOIN desk_links l ON l.id=CAST(h.id AS INTEGER) AND l.uid=h.uid
		WHERE h.kind='record' AND h.id=? AND h.uid=? AND l.profile=?
		AND NOT EXISTS(SELECT 1 FROM desk_links WHERE profile=l.profile AND id<>l.id)
		AND NOT EXISTS(SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op)
			WHERE p.kind='record' AND p.id=h.id))`, s.id, s.uid, s.profile).Scan(&valid)
	return err == nil && valid
}

type RebindState string

const (
	RebindPending   RebindState = "pending"
	RebindConflict  RebindState = "conflict"
	RebindOffline   RebindState = "offline"
	RebindConfirmed RebindState = "confirmed"
)

// State requires a fresh exchange. Neither an empty queue nor a cached
// "offline" badge authorizes the extension to finish the remaining steps.
func (s *RebindReceipt) State(ctx context.Context) RebindState {
	if s.round == nil {
		return RebindPending
	}
	c := s.client
	select {
	case <-ctx.Done():
		return RebindPending
	case <-c.ctx.Done():
		return RebindPending
	case <-s.round:
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.v == nil || c.epoch != s.epoch || !s.bound(ctx, c.v) {
		return RebindConflict
	}
	var pending, remote, local bool
	err := c.v.db.QueryRowContext(ctx, `SELECT
		EXISTS(SELECT 1 FROM desk_pending WHERE kind='record' AND id=? AND uid=?
			AND json_extract(next,'$.username')=? COLLATE NOCASE),
		EXISTS(SELECT 1 FROM desk_remote WHERE kind='record' AND id=? AND uid=?
			AND json_extract(data,'$.deleted_at') IS NULL AND json_extract(data,'$.username')=? COLLATE NOCASE),
		EXISTS(SELECT 1 FROM record WHERE id=? AND deleted_at IS NULL AND username=? COLLATE NOCASE)`,
		s.id, s.uid, s.email, s.id, s.uid, s.email, s.id, s.email).Scan(&pending, &remote, &local)
	if err != nil {
		return RebindPending
	}
	if !local {
		return RebindConflict
	}
	if c.status.State == "online" && remote && !pending {
		return RebindConfirmed
	}
	if c.status.State == "offline" && c.dialOffline && pending {
		return RebindOffline
	}
	return RebindPending
}
