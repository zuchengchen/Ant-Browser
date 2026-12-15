package keydesk

import (
	"context"
	"database/sql"
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// MofaBinding is captured before the import. A login, rename or relink while
// MOFA is authorizing must never redirect its result to another record.
type MofaBinding struct {
	client              *Client
	epoch               uint64
	profile, uid, email string
	id                  int64
	initial             sql.NullBool
}

func (c *Client) MofaBinding(ctx context.Context, profile, site, email string, id int64) *MofaBinding {
	c.mu.Lock()
	defer c.mu.Unlock()
	if site == "" || c.site != site || profile == "" || id <= 0 || email == "" {
		return nil
	}
	b := &MofaBinding{client: c, epoch: c.epoch, profile: profile, email: strings.ToLower(email), id: id}
	uid, _, initial, _, err := b.record(ctx)
	if err != nil || len(uid) != 32 {
		return nil
	}
	b.uid, b.initial = uid, initial
	return b
}

// Called with the client lock held. Return only the desktop identity and
// scheduling projection, never credentials or unrelated business fields.
func (b *MofaBinding) record(ctx context.Context) (string, int64, sql.NullBool, bool, error) {
	c := b.client
	if c.ctx.Err() != nil || b.epoch != c.epoch || c.v == nil || c.status.Initializing || c.status.State == "recovery" || c.v.cursor.Database == "" || c.v.get("recovery") != "" {
		return "", 0, sql.NullBool{}, false, errSession
	}
	var uid string
	var version int64
	var state sql.NullBool
	var pending bool
	err := c.v.db.QueryRowContext(ctx, `SELECT l.uid,r.version,r.schedulable,
		EXISTS(SELECT 1 FROM desk_pending p WHERE p.kind='record' AND p.id=h.id)
		FROM desk_links l JOIN record r ON r.id=l.id
		JOIN desktop_head h ON h.kind='record' AND h.id=CAST(r.id AS TEXT) AND h.uid=l.uid
		WHERE l.id=? AND l.profile=? AND r.username=? COLLATE NOCASE AND r.deleted_at IS NULL
		AND NOT EXISTS(SELECT 1 FROM desk_links WHERE profile=l.profile AND id<>l.id)
		AND NOT EXISTS(SELECT 1 FROM desk_conflict c JOIN desk_pending p USING(op) WHERE p.kind='record' AND p.id=h.id)`, b.id, b.profile, b.email).Scan(&uid, &version, &state, &pending)
	return uid, version, state, pending, err
}

// SaveScheduling records the verified MOFA observation immediately, without
// starting a desktop edit. The server owns the canonical flag and version.
// A normal sync push deliberately ignores this field.
func (b *MofaBinding) SaveScheduling(ctx context.Context, observed *bool) string {
	if b == nil {
		return "unconfirmed"
	}
	c := b.client
	c.mu.Lock()
	defer c.mu.Unlock()
	uid, version, was, pending, err := b.record(ctx)
	if err != nil || uid != b.uid {
		return "unconfirmed"
	}
	state := sql.NullBool{Valid: observed != nil}
	if observed != nil {
		state.Bool = *observed
	}
	if state != was {
		// A newer refresh or a manual scheduling change wins over an older
		// observation. An unrelated local edit can still be preserved.
		if was != b.initial {
			return "conflict"
		}
		res, err := c.v.db.ExecContext(ctx, `UPDATE record SET schedulable=? WHERE id=? AND version=?
			AND (SELECT op FROM desktop_context WHERE id=1)=''`, state, b.id, version)
		if err != nil {
			return "unconfirmed"
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return "unconfirmed"
		}
		c.change("record", "sub2api_sync", b.id)
	}
	if pending || c.status.State != "online" {
		return "local"
	}
	// Never fall back to refresh-info (overwrites other fields), or to
	// PATCH /schedulable (writes the live switch a second time).
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	request := encode(map[string]any{"uid": uid, "version": version, "email": b.email})
	r, h, err := c.request(ctx, "POST", "/api/records/"+strconv.FormatInt(b.id, 10)+"/refresh-scheduling", request, c.auth, true)
	if err != nil {
		if c.epoch != b.epoch {
			return "unconfirmed"
		}
		return "local"
	}
	if r.Status == 401 || r.Status == 403 {
		c.deny(h)
		c.report()
		return "unconfirmed"
	}
	if r.Status == 409 {
		return "conflict"
	}
	if r.Status != 200 {
		return "local"
	}
	c.signal()
	var reply struct {
		ID      int64  `json:"id"`
		UID     string `json:"uid"`
		Known   *bool  `json:"schedulable_known"`
		Enabled *bool  `json:"schedulable"`
	}
	uid, _, now, pending, err := b.record(ctx)
	if err != nil || uid != b.uid || pending || now != state {
		return "conflict"
	}
	if json.Unmarshal([]byte(r.Body), &reply) != nil || reply.ID != b.id || reply.UID != b.uid || reply.Known == nil || reply.Enabled == nil {
		return "local"
	}
	if *reply.Known != state.Valid || *reply.Enabled != state.Bool {
		return "conflict"
	}
	return "confirmed"
}
