package backend

import (
	"context"
	"strings"
	"time"

	"ant-chrome/backend/internal/keypouch"
)

// The record in the signed claim supplies the account. The local preference
// supplies a separate, existing browser instance for this one login attempt.
func (a *App) openKeyPouchGPTRecord(ctx context.Context, device *keypouch.Device, site, path, ticket string, claim keyPouchOpenClaim, focusWindow func(int) bool) error {
	if !claim.CredentialSync {
		// The server has already completed this login ticket.
		return nil
	}
	id, err := a.keyPouchGPTLoginProfileID()
	a.browserMgr.InitData()
	if err != nil || !a.keyPouchGPTLoginTargetAvailable(id) {
		return device.Post(ctx, path+"fail", map[string]string{"reason": "profile_unavailable"}, nil)
	}
	if reason := a.openKeyPouchWindow(ctx, id, focusWindow); reason != "" {
		return device.Post(ctx, path+"fail", map[string]string{"reason": reason}, nil)
	}
	if !a.keyPouchGPTLoginTargetAvailable(id) {
		return device.Post(ctx, path+"fail", map[string]string{"reason": "profile_unavailable"}, nil)
	}
	credential, err := fetchKeyPouchCredential(ctx, device, path, site, claim, id)
	ready := err == nil && credential.Validate() == nil && strings.HasPrefix(credential.LoginBinding, ticket+".")
	status := "failed"
	if ready {
		status = "synced"
	}
	postReceipt := func(op string, body map[string]any) error {
		err := device.Post(ctx, path+op, body, nil)
		if err != nil && ctx.Err() == nil {
			// The receipt is idempotent if the server's first reply is lost.
			return device.Post(ctx, path+op, body, nil)
		}
		return err
	}
	// The extension can claim a login attempt only after the server has recorded
	// the verified credential delivery for the selected record and target ID.
	if err := postReceipt("complete", map[string]any{"profile_id": id, "opened": true, "credential_status": status}); err != nil {
		return err
	}
	a.notifyKeyPouchRuntime()
	started := ready && a.startKeyPouchGPTLogin(ctx, id, ticket, credential) == nil
	return postReceipt("login-status", map[string]any{"profile_id": id, "started": started})
}

func (a *App) keyPouchGPTLoginTargetAvailable(id string) bool {
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	p := m.Profiles[id]
	if id == "" || p == nil || p.ProfileId != id || p.DeletedAt != "" || !a.uniqueGPTProfileDirLocked(p) {
		return false
	}
	if m.ProfileDAO == nil {
		return true
	}
	saved, err := m.ProfileDAO.GetById(id)
	return err == nil && saved != nil && saved.DeletedAt == ""
}

func (a *App) startKeyPouchGPTLogin(ctx context.Context, id, ticket string, credential localGPTCredential) error {
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	p := m.Profiles[id]
	if p == nil || p.DeletedAt != "" || !p.Running {
		return errGPTCredentialTarget
	}
	dir, err := a.keyPouchGPTExtensionLocked(p, m.ProfileExtensionLoadPaths(p))
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return launchGPTSession(ctx, p.DebugPort, m.ResolveUserDataDir(p), dir, ticket, credential)
}
