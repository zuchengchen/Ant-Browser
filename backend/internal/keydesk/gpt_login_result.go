package keydesk

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

// GPTLoginGrant is held in Ant memory for one verified extension handoff.
// Never keep a plaintext password, seed or ticket in the callback registry.
// Only the latest login initiated through this grant may write a result.
// All fields below are accessed under Client.mu.
type GPTLoginGrant struct {
	client                      *Client
	owner, database, generation string
	profile, uid                string
	fingerprint                 [32]byte
	attempt                     [32]byte
	status, session             string
	version, revision           int64
	expires                     time.Time
}

func gptFingerprint(c keypouch.LocalGPTCredential) [32]byte {
	return sha256.Sum256([]byte(encode([]any{c.Site, c.RecordID, c.Email, c.Password, c.TOTPSecret})))
}

// Without a linked local record no receipt can be issued. A conflict or a
// locked vault must not turn into a fallback to an older website binding.
func (c *Client) GPTLoginGrant(ctx context.Context, profile string, delivered keypouch.LocalGPTCredential) (*GPTLoginGrant, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ctx.Err() != nil || c.status.State == "locked" || c.status.State == "auth" {
		return nil, errSession
	}
	if c.v == nil {
		return nil, nil
	}
	var uid string
	err := c.v.db.QueryRowContext(ctx, "SELECT uid FROM desk_links WHERE id=? OR profile=?", delivered.RecordID, profile).Scan(&uid)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	g := &GPTLoginGrant{
		client: c, owner: c.auth.UID, database: c.v.cursor.Database, generation: c.v.cursor.Generation,
		profile: profile, uid: uid, fingerprint: gptFingerprint(delivered),
	}
	if _, _, err := g.record(ctx, delivered); err != nil {
		return nil, err
	}
	return g, nil
}

func (g *GPTLoginGrant) record(ctx context.Context, current keypouch.LocalGPTCredential) (store.Record, int64, error) {
	c := g.client
	v := c.v
	if c.ctx.Err() != nil || c.auth.UID != g.owner || v == nil || v.cursor.Database == "" || v.cursor.Database != g.database ||
		v.cursor.Generation != g.generation || c.status.Initializing ||
		c.status.State == "recovery" || v.get("recovery") != "" {
		return store.Record{}, 0, errSession
	}
	if g.profile == "" || g.uid == "" || current.Validate() != nil || current.LoginSecretsPending ||
		gptFingerprint(current) != g.fingerprint || current.Site != c.site {
		return store.Record{}, 0, store.ErrConflict
	}
	id := strconv.FormatInt(current.RecordID, 10)
	var revision int64
	err := v.db.QueryRowContext(ctx, `SELECT h.revision FROM desk_links l JOIN desktop_head h ON h.uid=l.uid
		WHERE h.kind='record' AND h.id=? AND h.uid=? AND l.id=? AND l.profile=?
		AND NOT EXISTS (SELECT 1 FROM desk_links WHERE profile=l.profile AND id<>l.id)
		AND NOT EXISTS (SELECT 1 FROM desk_conflict JOIN desk_pending USING(op) WHERE kind='record' AND id=h.id)`,
		id, g.uid, current.RecordID, g.profile).Scan(&revision)
	if err != nil || revision <= 0 {
		return store.Record{}, 0, store.ErrConflict
	}
	r, err := v.st.GetRecord(ctx, current.RecordID, true)
	if err != nil {
		return store.Record{}, 0, err
	}
	if r.DeletedAt != nil || r.Password == nil || r.TOTPSecret == nil || !strings.EqualFold(r.Username, current.Email) ||
		*r.Password != current.Password || *r.TOTPSecret != current.TOTPSecret {
		return store.Record{}, 0, store.ErrConflict
	}
	return r, revision, nil
}

func (g *GPTLoginGrant) Begin(ctx context.Context, current keypouch.LocalGPTCredential) (string, error) {
	g.client.mu.Lock()
	defer g.client.mu.Unlock()
	g.attempt = [32]byte{}
	r, revision, err := g.record(ctx, current)
	if err != nil {
		return "", err
	}
	// Pausing sync changes the RPC epoch, but does not lock the vault.
	// A lock/reopen, even for the same user, invalidates pending attempts.
	v := g.client.v
	if v.gptLoginSession == "" {
		v.gptLoginSession = newID()
	}
	token := newID()
	g.attempt, g.session, g.expires = sha256.Sum256([]byte(token)), v.gptLoginSession, time.Now().Add(15*time.Minute)
	g.version, g.revision, g.status = r.Version, revision, r.LoginStatus
	return token, nil
}

// Finish consumes a one-time attempt and uses the same atomic journal as an
// offline edit. A successful return confirms the local record, never the web.
func (g *GPTLoginGrant) Finish(ctx context.Context, current keypouch.LocalGPTCredential, attempt, email, result string) (supported bool, err error) {
	c := g.client
	c.mu.Lock()
	defer c.mu.Unlock()
	if !time.Now().Before(g.expires) {
		g.attempt = [32]byte{}
	}
	if attempt == "" || sha256.Sum256([]byte(attempt)) != g.attempt {
		return false, store.ErrConflict
	}
	g.attempt = [32]byte{}
	if !strings.EqualFold(email, current.Email) {
		return false, store.ErrConflict
	}
	switch result {
	case "success", "rejected":
	case "totp_verified", "totp_rejected":
		if strings.TrimSpace(current.TOTPSecret) == "" {
			return false, store.ErrConflict
		}
	default:
		return false, store.ErrConflict
	}
	r, revision, err := g.record(ctx, current)
	if err != nil {
		return false, err
	}
	// The local journal revision also changes if a newer manual or remote
	// status is applied and then restored without changing record.version.
	if c.v.gptLoginSession != g.session || revision != g.revision || r.Version != g.version || r.LoginStatus != g.status {
		return false, store.ErrConflict
	}
	v := c.v
	if result == "totp_rejected" {
		if err = v.st.SetTotpInvalid(ctx, r.ID, true); err != nil {
			return false, err
		}
		c.change("record", "login_result", r.ID)
		c.report()
		return v.loginResultSync, nil
	}
	clearTotp := result == "totp_verified" && r.TotpInvalid
	if result == "totp_verified" {
		result = "success"
	}
	statusChanged := r.LoginStatus != result
	if statusChanged {
		if err = v.beginLocalWrite(false); err != nil {
			return false, err
		}
		defer v.db.Exec(resetContext)
		if err = v.st.UpdateDesktopLoginResult(ctx, v.user.ID, r.ID, r.Version, r.LoginStatus, result, clearTotp); err != nil {
			return false, err
		}
	} else if clearTotp {
		if err = v.st.SetTotpInvalid(ctx, r.ID, false); err != nil {
			return false, err
		}
	}
	if statusChanged || clearTotp {
		c.change("record", "login_result", r.ID)
		c.report()
	}
	if statusChanged {
		c.signal()
	}
	return v.loginResultSync, nil
}
