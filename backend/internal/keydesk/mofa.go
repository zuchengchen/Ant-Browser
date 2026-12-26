package keydesk

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"
)

// MofaBinding is captured before the import. A login, rename or relink while
// MOFA is authorizing must never redirect its result to another record.
type MofaBinding struct {
	client               *Client
	vault                *vault
	profile, uid, email  string
	database, generation string
	id                   int64
	initial              sql.NullBool
}

func (c *Client) MofaBinding(ctx context.Context, profile, site, email string, id int64) *MofaBinding {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.v == nil || site == "" || c.site != site || profile == "" || id <= 0 || email == "" {
		return nil
	}
	b := &MofaBinding{
		client: c, vault: c.v, profile: profile, email: strings.ToLower(email), id: id,
		database: c.v.cursor.Database, generation: c.v.cursor.Generation,
	}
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
	if c.ctx.Err() != nil || c.v != b.vault || c.status.Initializing || c.status.State == "recovery" ||
		b.database == "" || b.database != c.v.cursor.Database || b.generation != c.v.cursor.Generation ||
		c.v.get("recovery") != "" {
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

const initMofaQueue = `
CREATE TABLE IF NOT EXISTS desk_mofa_scheduling(
    id INTEGER PRIMARY KEY, token TEXT NOT NULL, uid TEXT NOT NULL, profile TEXT NOT NULL,
    email TEXT NOT NULL, database_id TEXT NOT NULL, generation TEXT NOT NULL,
    observed INTEGER, baseline INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending'
);
`

type mofaQueueItem struct {
	ID    int64  `json:"id"`
	State string `json:"state"`
	Kind  string `json:"kind,omitempty"`
}

type mofaVerification struct {
	mofaQueueItem
	token, uid, profile, email, database, generation string
	observed, baseline                               sql.NullBool
	attempts                                         int
}

const selectMofaVerification = `SELECT id,state,token,uid,profile,email,database_id,generation,
 observed,baseline,attempts FROM desk_mofa_scheduling`

func readMofaVerification(row *sql.Row) (mofaVerification, error) {
	var j mofaVerification
	err := row.Scan(&j.ID, &j.State, &j.token, &j.uid, &j.profile, &j.email,
		&j.database, &j.generation, &j.observed, &j.baseline, &j.attempts)
	return j, err
}

// SaveScheduling commits the observation and the task that will verify it.
// Schedulable is server-owned, so this does not create an ordinary record edit.
func (b *MofaBinding) SaveScheduling(ctx context.Context, observed *bool) string {
	if b == nil {
		return "unconfirmed"
	}
	c := b.client
	c.mu.Lock()
	defer c.mu.Unlock()
	uid, _, was, _, err := b.record(ctx)
	if err != nil || uid != b.uid {
		return "unconfirmed"
	}
	state := sql.NullBool{Valid: observed != nil}
	if observed != nil {
		state.Bool = *observed
	}
	if state != was && was != b.initial {
		return "conflict"
	}

	v := c.v
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return "unconfirmed"
	}
	defer tx.Rollback()
	job, err := readMofaVerification(tx.QueryRowContext(ctx, selectMofaVerification+" WHERE id=?", b.id))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "unconfirmed"
	}
	if err == nil && state == was && state == job.observed && job.State != "conflict" &&
		job.uid == uid && job.profile == b.profile && job.email == b.email &&
		job.database == v.cursor.Database && job.generation == v.cursor.Generation {
		return "local"
	}
	var baseline sql.NullBool
	err = tx.QueryRowContext(ctx, `SELECT json_extract(data,'$.schedulable') FROM desk_remote
 WHERE kind='record' AND id=? AND uid=?`, strconv.FormatInt(b.id, 10), uid).Scan(&baseline)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "unconfirmed"
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO desk_mofa_scheduling(id,token,uid,profile,email,database_id,generation,observed,baseline)
 VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,uid=excluded.uid,
 profile=excluded.profile,email=excluded.email,database_id=excluded.database_id,generation=excluded.generation,
 observed=excluded.observed,baseline=excluded.baseline,attempts=0,retry_at=0,state='pending'`,
		b.id, newID(), uid, b.profile, b.email, v.cursor.Database, v.cursor.Generation, state, baseline); err != nil {
		return "unconfirmed"
	}
	if state != was {
		if err = projectMofaScheduling(ctx, tx, b.id, state); err != nil {
			return "unconfirmed"
		}
	}
	if err = tx.Commit(); err != nil {
		return "unconfirmed"
	}
	if state != was {
		c.change("record", "sub2api_sync", b.id)
	}
	c.report()
	c.signal()
	return "local"
}

func projectMofaScheduling(ctx context.Context, tx *sql.Tx, id int64, state sql.NullBool) error {
	// The local observation must not appear in the ordinary desktop journal
	// before Key verifies it. The transaction preserves the caller's op label.
	if _, err := tx.ExecContext(ctx, "UPDATE desktop_context SET quiet=1 WHERE id=1"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE record SET schedulable=? WHERE id=?", state, id); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "UPDATE desktop_context SET quiet=0 WHERE id=1")
	return err
}

const mofaLocalRecord = `SELECT r.schedulable
 FROM desk_links l JOIN record r ON r.id=l.id
 JOIN desktop_head h ON h.kind='record' AND h.id=CAST(r.id AS TEXT) AND h.uid=l.uid
 WHERE l.id=? AND l.uid=? AND l.profile=? AND r.username=? COLLATE NOCASE
 AND r.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM desk_links WHERE profile=l.profile AND id<>l.id)`

func (j mofaVerification) currentRecord(row *sql.Row, v *vault) (sql.NullBool, error) {
	if j.database != v.cursor.Database || j.generation != v.cursor.Generation {
		return sql.NullBool{}, sql.ErrNoRows
	}
	var state sql.NullBool
	err := row.Scan(&state)
	return state, err
}

// A canonical update to other fields can carry the old scheduling state. Keep
// the observation visible while verification is queued, but yield to a newer
// scheduling state that Key actually recorded for the same account.
func (v *vault) applyMofaProjection(ctx context.Context, tx *sql.Tx, id string) error {
	job, err := readMofaVerification(tx.QueryRowContext(ctx, selectMofaVerification+` WHERE id=? AND state<>'conflict'`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	state, err := job.currentRecord(tx.QueryRowContext(ctx, mofaLocalRecord, job.ID, job.uid, job.profile, job.email), v)
	if errors.Is(err, sql.ErrNoRows) {
		_, err = tx.ExecContext(ctx, "UPDATE desk_mofa_scheduling SET state='conflict' WHERE token=?", job.token)
		return err
	}
	if err != nil {
		return err
	}
	if state != job.baseline {
		if state == job.observed {
			_, err = tx.ExecContext(ctx, "DELETE FROM desk_mofa_scheduling WHERE token=?", job.token)
		} else {
			_, err = tx.ExecContext(ctx, "UPDATE desk_mofa_scheduling SET state='conflict' WHERE token=?", job.token)
		}
		return err
	}
	if state != job.observed {
		return projectMofaScheduling(ctx, tx, job.ID, job.observed)
	}
	return nil
}

func (v *vault) mofaQueue() ([]mofaQueueItem, error) {
	rows, err := v.db.Query(`SELECT id,state,'' AS kind FROM desk_mofa_scheduling
		UNION ALL SELECT id,state,'observation' FROM desk_mofa_info ORDER BY id,kind`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []mofaQueueItem{}
	for rows.Next() {
		var item mofaQueueItem
		if err := rows.Scan(&item.ID, &item.State, &item.Kind); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

// An explicit sync can retry transient failures immediately. An unsupported
// version is also probed periodically so an upgrade needs no new import.
func (v *vault) retryMofa() error {
	_, err := v.db.Exec(`UPDATE desk_mofa_scheduling SET retry_at=0 WHERE state IN ('retry','unavailable');
		UPDATE desk_mofa_info SET retry_at=0 WHERE state IN ('retry','unavailable','source_mismatch');`)
	return err
}

func (v *vault) deferMofa(j mofaVerification, state string, delay time.Duration) error {
	_, err := v.db.Exec(`UPDATE desk_mofa_scheduling SET state=?,attempts=attempts+1,retry_at=? WHERE token=?`,
		state, time.Now().Add(delay).UnixMilli(), j.token)
	return err
}

// Called after the ordinary background exchange. The server receives only the
// current canonical identity/version and rereads the MOFA source itself.
func (c *Client) verifyMofa() error {
	v := c.v
	ctx := c.ctx
	due := time.Now().UnixMilli()
	job, err := readMofaVerification(v.db.QueryRowContext(ctx, selectMofaVerification+`
 WHERE state<>'conflict' AND retry_at<=?
 AND NOT EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE state='unavailable' AND retry_at>?)
 AND NOT EXISTS(SELECT 1 FROM desk_pending WHERE kind='record' AND desk_pending.id=CAST(desk_mofa_scheduling.id AS TEXT))
 ORDER BY retry_at,id LIMIT 1`, due, due))
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = job.currentRecord(v.db.QueryRowContext(ctx, mofaLocalRecord, job.ID, job.uid, job.profile, job.email), v)
	if errors.Is(err, sql.ErrNoRows) {
		return v.deferMofa(job, "conflict", 0)
	}
	if err != nil {
		return err
	}
	var version int64
	err = v.db.QueryRowContext(ctx, `SELECT json_extract(data,'$.version') FROM desk_remote
 WHERE kind='record' AND id=? AND uid=? AND json_extract(data,'$.username')=? COLLATE NOCASE
 AND json_extract(data,'$.deleted_at') IS NULL`, strconv.FormatInt(job.ID, 10), job.uid, job.email).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return v.deferMofa(job, "conflict", 0)
	}
	if err != nil {
		return err
	}
	delay := time.Duration(min(2<<min(job.attempts, 5), 60)) * time.Second
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	request := encode(map[string]any{"uid": job.uid, "version": version, "email": job.email})
	r, h, err := c.request(ctx, "POST", "/api/records/"+strconv.FormatInt(job.ID, 10)+"/refresh-scheduling", request, c.auth, true)
	if errors.Is(err, errStopped) {
		return nil
	}
	if err != nil {
		return v.deferMofa(job, "retry", delay)
	}
	if r.Status == 401 || r.Status == 403 {
		c.deny(h)
		return nil
	}
	if r.Status != 200 {
		var failure struct{ Error string }
		_ = json.Unmarshal([]byte(r.Body), &failure)
		if r.Status == 404 && failure.Error == "" || r.Status == 405 {
			return v.deferMofa(job, "unavailable", 5*time.Minute)
		}
		return v.deferMofa(job, "retry", delay)
	}

	var reply struct {
		ID      int64  `json:"id"`
		UID     string `json:"uid"`
		Known   *bool  `json:"schedulable_known"`
		Enabled *bool  `json:"schedulable"`
	}
	if json.Unmarshal([]byte(r.Body), &reply) != nil || reply.ID != job.ID || reply.UID != job.uid ||
		reply.Known == nil || reply.Enabled == nil || !*reply.Known && *reply.Enabled {
		return v.deferMofa(job, "retry", delay)
	}
	return c.finishMofaVerification(job, sql.NullBool{Valid: *reply.Known, Bool: *reply.Enabled})
}

func (c *Client) finishMofaVerification(job mofaVerification, verified sql.NullBool) error {
	v, ctx := c.v, c.ctx
	tx, err := v.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var current bool
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM desk_mofa_scheduling WHERE token=? AND state<>'conflict')", job.token).Scan(&current); err != nil || !current {
		return err
	}
	state, err := job.currentRecord(tx.QueryRowContext(ctx, mofaLocalRecord, job.ID, job.uid, job.profile, job.email), v)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err = tx.ExecContext(ctx, "UPDATE desk_mofa_scheduling SET state='conflict' WHERE token=?", job.token); err != nil {
			return err
		}
		return tx.Commit()
	}
	if err != nil {
		return err
	}
	if state != job.observed {
		_, err = tx.ExecContext(ctx, "UPDATE desk_mofa_scheduling SET state='conflict' WHERE token=?", job.token)
		if err != nil {
			return err
		}
		return tx.Commit()
	}
	if state != verified {
		if err = projectMofaScheduling(ctx, tx, job.ID, verified); err != nil {
			return err
		}
	}
	if job.observed == verified {
		_, err = tx.ExecContext(ctx, "DELETE FROM desk_mofa_scheduling WHERE token=?", job.token)
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE desk_mofa_scheduling SET state='conflict' WHERE token=?", job.token)
	}
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if state != verified {
		c.change("record", "sub2api_sync", job.ID)
	}
	c.signal()
	return nil
}
