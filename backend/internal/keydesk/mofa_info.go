package keydesk

import (
	"ant-chrome/backend/internal/keydesk/store"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/mail"
	"strings"
	"time"
)

var ErrMofaRecordUnavailable = errors.New("请先解锁本机账号库并完成首次同步或恢复")

type MofaInfoSession struct {
	vault                *vault
	database, generation string
}

type MofaInfoTarget struct {
	Email string

	session  MofaInfoSession
	cursor   store.DesktopCursor
	scope    store.RecordInfoScope
	id       int64
	uid      string
	version  int64
	previous string
}

type mofaInfoObservation struct {
	Op      string              `json:"op"`
	ID      int64               `json:"id"`
	UID     string              `json:"uid"`
	Version int64               `json:"version"`
	Email   string              `json:"email"`
	Site    string              `json:"site"`
	Cursor  store.DesktopCursor `json:"cursor"`
	Deleted bool                `json:"deleted,omitempty"`
	Values  map[string]any      `json:"values"`
}

const initMofaInfoQueue = `
CREATE TABLE IF NOT EXISTS desk_mofa_info(
    id INTEGER PRIMARY KEY, op TEXT NOT NULL UNIQUE, data TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', retry_at INTEGER NOT NULL DEFAULT 0
);
`

func (c *Client) MofaRecordInfoSession() (MofaInfoSession, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.mofaRecordInfoSession()
}

func (c *Client) mofaRecordInfoSession() (MofaInfoSession, error) {
	v := c.v
	if c.ctx.Err() != nil || v == nil || c.status.Initializing || c.auth.User.MustChangePassword ||
		c.status.State == "recovery" || v.get("recovery") != "" || v.cursor.Database == "" || v.cursor.Generation == "" {
		return MofaInfoSession{}, ErrMofaRecordUnavailable
	}
	return MofaInfoSession{vault: v, database: v.cursor.Database, generation: v.cursor.Generation}, nil
}

func mofaRecordEmail(raw string) string {
	email := strings.TrimSpace(raw)
	address, err := mail.ParseAddress(email)
	if err != nil || len(email) > 254 || address.Address != email || strings.ContainsAny(email, "\r\n ") {
		return ""
	}
	return strings.ToLower(email)
}

func (c *Client) MofaRecordInfoTargets(ctx context.Context, scope store.RecordInfoScope, id, version int64) ([]MofaInfoTarget, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	session, err := c.mofaRecordInfoSession()
	if err != nil {
		return nil, err
	}
	v := session.vault
	c.lastUse, c.warning = time.Now(), false
	if id == 0 && scope.GroupID > 0 {
		var exists bool
		if err := v.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM grp WHERE id=?)", scope.GroupID).Scan(&exists); err != nil {
			return nil, err
		}
		if !exists {
			return nil, store.ErrNotFound
		}
	}
	rows, err := v.db.QueryContext(ctx, `SELECT r.id,r.username,r.version,h.uid,coalesce(m.op,'')
		FROM record r JOIN desktop_head h ON h.kind='record' AND h.id=CAST(r.id AS TEXT)
		LEFT JOIN desk_mofa_info m ON m.id=r.id
		WHERE (?=0 OR r.id=?) AND (?=0 OR r.group_id=?) AND (r.deleted_at IS NOT NULL)=?
		ORDER BY r.id`, id, id, scope.GroupID, scope.GroupID, scope.Deleted)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var targets []MofaInfoTarget
	for rows.Next() {
		target := MofaInfoTarget{session: session, cursor: v.cursor, scope: scope}
		var username string
		if err := rows.Scan(&target.id, &username, &target.version, &target.uid, &target.previous); err != nil {
			return nil, err
		}
		target.Email = mofaRecordEmail(username)
		if id != 0 {
			if target.version != version {
				return nil, store.ErrConflict
			}
			if target.Email == "" {
				return nil, store.ErrInvalid
			}
		}
		targets = append(targets, target)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if id != 0 && len(targets) == 0 {
		return nil, store.ErrNotFound
	}
	return targets, nil
}

func (o mofaInfoObservation) matchesRecord(ctx context.Context, tx *sql.Tx, groupID int64) (bool, error) {
	var uid, username string
	var version int64
	err := tx.QueryRowContext(ctx, `SELECT h.uid,r.username,r.version FROM record r
		JOIN desktop_head h ON h.kind='record' AND h.id=CAST(r.id AS TEXT)
		WHERE r.id=? AND (?=0 OR r.group_id=?) AND (r.deleted_at IS NOT NULL)=?`, o.ID, groupID, groupID, o.Deleted).
		Scan(&uid, &username, &version)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return uid == o.UID && version == o.Version && mofaRecordEmail(username) == o.Email, err
}

func (c *Client) SaveMofaRecordInfo(ctx context.Context, target MofaInfoTarget, site string, values map[string]any) (store.RecordInfoResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var result store.RecordInfoResult
	session, err := c.mofaRecordInfoSession()
	if err != nil {
		return result, err
	}
	if session != target.session || target.Email == "" {
		return result, store.ErrConflict
	}
	v := session.vault
	observation := mofaInfoObservation{Op: newID(), ID: target.id, UID: target.uid, Version: target.version,
		Email: target.Email, Site: site, Cursor: target.cursor, Deleted: target.scope.Deleted, Values: values}
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return result, err
	}
	defer tx.Rollback()
	matches, err := observation.matchesRecord(ctx, tx, target.scope.GroupID)
	if err != nil {
		return result, err
	}
	if !matches {
		return result, store.ErrConflict
	}
	var previous mofaInfoObservation
	var data, state string
	err = tx.QueryRowContext(ctx, "SELECT data,state FROM desk_mofa_info WHERE id=?", target.id).Scan(&data, &state)
	if err == nil {
		err = json.Unmarshal([]byte(data), &previous)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return result, err
	}
	if previous.Op != target.previous {
		return result, store.ErrConflict
	}
	// Prefixing the journal operation keeps this observation out of the
	// ordinary edit queue. Subsequent edits diff against the displayed row.
	if _, err = tx.ExecContext(ctx, "UPDATE desktop_context SET op=?,actor=?,device=?,quiet=0", "mofa:"+observation.Op, v.user.ID, v.device); err != nil {
		return result, err
	}
	result, err = v.st.ProjectMofaRecordInfo(ctx, tx, observation.ID, observation.Values)
	if err != nil || len(observation.Values) == 0 {
		return result, err
	}
	if state != "conflict" && previous.Version == observation.Version && previous.UID == observation.UID &&
		previous.Email == observation.Email && previous.Site == observation.Site && previous.Cursor.Database == observation.Cursor.Database &&
		previous.Cursor.Generation == observation.Cursor.Generation {
		for role, value := range observation.Values {
			previous.Values[role] = value
		}
		observation.Values = previous.Values
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO desk_mofa_info(id,op,data) VALUES(?,?,?)
		ON CONFLICT(id) DO UPDATE SET op=excluded.op,data=excluded.data,state='pending',retry_at=0`, observation.ID, observation.Op, encode(observation)); err != nil {
		return result, err
	}
	if _, present := observation.Values["schedulable"]; present {
		if _, err = tx.ExecContext(ctx, "DELETE FROM desk_mofa_scheduling WHERE id=? AND uid=?", observation.ID, observation.UID); err != nil {
			return result, err
		}
	}
	if _, err = tx.ExecContext(ctx, resetContext); err != nil {
		return result, err
	}
	publish, err := v.st.RefreshDesktop(ctx, tx, false, map[int64]bool{observation.ID: true})
	if err != nil {
		return result, err
	}
	if err := tx.Commit(); err != nil {
		return result, err
	}
	publish()
	if len(result.Updated) > 0 {
		c.change("record", "sub2api_sync", observation.ID)
	}
	c.report()
	c.signal()
	return result, nil
}

func (v *vault) applyMofaInfoProjection(ctx context.Context, tx *sql.Tx, id string) error {
	var data string
	err := tx.QueryRowContext(ctx, "SELECT data FROM desk_mofa_info WHERE id=? AND state<>'conflict'", id).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var observation mofaInfoObservation
	if err := json.Unmarshal([]byte(data), &observation); err != nil {
		return err
	}
	if observation.Cursor.Database != v.cursor.Database || observation.Cursor.Generation != v.cursor.Generation {
		return nil
	}
	matches, err := observation.matchesRecord(ctx, tx, 0)
	if err != nil || !matches {
		return err
	}
	_, err = v.st.ProjectMofaRecordInfo(ctx, tx, observation.ID, observation.Values)
	return err
}

func (v *vault) settleMofaInfo(ctx context.Context, observation mofaInfoObservation, state string, delay time.Duration) error {
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if state == "" || state == "conflict" {
		// The observation may be newer than the current local row. Reapply
		// Key's canonical record, including when the receipt changed no fields.
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO desk_dirty(kind,id)
			SELECT kind,id FROM desk_remote WHERE kind='record' AND id=CAST(? AS TEXT) AND uid=?`, observation.ID, observation.UID); err != nil {
			return err
		}
	}
	if state == "" {
		_, err = tx.ExecContext(ctx, "DELETE FROM desk_mofa_info WHERE op=?", observation.Op)
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE desk_mofa_info SET state=?,retry_at=? WHERE op=?", state, time.Now().Add(delay).UnixMilli(), observation.Op)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

// Called after the ordinary exchange, which publishes local record creation
// and obtains current Key versions before sending independent observations.
func (c *Client) syncMofaInfo() error {
	v, ctx := c.v, c.ctx
	for range 16 {
		var data string
		now := time.Now().UnixMilli()
		err := v.db.QueryRowContext(ctx, `SELECT data FROM desk_mofa_info m
			WHERE m.state<>'conflict' AND m.retry_at<=?
			AND NOT EXISTS(SELECT 1 FROM desk_mofa_info blocked WHERE blocked.retry_at>?
				AND (blocked.state='unavailable' OR (blocked.state='source_mismatch'
					AND json_extract(blocked.data,'$.site')=json_extract(m.data,'$.site'))))
			AND NOT EXISTS(SELECT 1 FROM desk_pending p WHERE p.kind='record' AND p.id=CAST(m.id AS TEXT))
			ORDER BY m.retry_at,m.id LIMIT 1`, now, now).Scan(&data)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var observation mofaInfoObservation
		if err := json.Unmarshal([]byte(data), &observation); err != nil {
			return err
		}
		if observation.Cursor.Database != v.cursor.Database || observation.Cursor.Generation != v.cursor.Generation {
			if err := v.settleMofaInfo(ctx, observation, "conflict", 0); err != nil {
				return err
			}
			c.signal()
			continue
		}
		requestCtx, cancel := context.WithTimeout(ctx, 7*time.Second)
		reply, headers, err := c.request(requestCtx, "POST", "/api/desktop/mofa-observation", data, c.auth, true)
		cancel()
		if errors.Is(err, errStopped) {
			return nil
		}
		if err != nil {
			return v.settleMofaInfo(ctx, observation, "retry", 30*time.Second)
		}
		if reply.Status == 401 || reply.Status == 403 {
			c.deny(headers)
			return nil
		}
		var result struct {
			Confirmed string `json:"confirmed"`
			ID        int64  `json:"id"`
			UID       string `json:"uid"`
			Version   int64  `json:"version"`
			Error     string `json:"error"`
		}
		decoded := json.Unmarshal([]byte(reply.Body), &result) == nil
		switch {
		case reply.Status == 200 && decoded && result.Confirmed == observation.Op && result.ID == observation.ID &&
			result.UID == observation.UID && result.Version >= observation.Version:
			err = v.settleMofaInfo(ctx, observation, "", 0)
		case reply.Status == 409 && result.Error != "mofa_source_mismatch", reply.Status == 400:
			err = v.settleMofaInfo(ctx, observation, "conflict", 0)
		case reply.Status == 409 && result.Error == "mofa_source_mismatch":
			return v.settleMofaInfo(ctx, observation, "source_mismatch", 5*time.Minute)
		case reply.Status == 404, reply.Status == 405, result.Error == "mofa_source_not_configured":
			return v.settleMofaInfo(ctx, observation, "unavailable", 5*time.Minute)
		default:
			return v.settleMofaInfo(ctx, observation, "retry", 30*time.Second)
		}
		if err != nil {
			return err
		}
		c.signal()
	}
	return nil
}
