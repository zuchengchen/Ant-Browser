package backend

import (
	"context"
	"path/filepath"
	"strings"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/logger"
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
	// Claim the receipt from this process after the server has recorded the
	// verified credential delivery. The instance browser may not reach KeyPouch.
	if err := postReceipt("complete", map[string]any{"profile_id": id, "opened": true, "credential_status": status}); err != nil {
		return err
	}
	a.notifyKeyPouchRuntime()
	started := false
	if ready {
		if attempt, err := device.ClaimGPTLoginAttempt(ctx, credential.LoginBinding); err != nil {
			logger.New("KeyPouch").Warn("未能领取 GPT 登录回执", logger.F("error", err.Error()))
		} else {
			credential.LoginAttempt = attempt
		}
		if err := a.startKeyPouchGPTLogin(ctx, id, ticket, func() (localGPTCredential, error) {
			return credential, nil
		}); err != nil {
			logger.New("KeyPouch").Warn("未能在目标实例启动 GPT 登录",
				logger.F("profile_id", id),
				logger.F("error", err.Error()),
			)
		} else {
			started = true
		}
	}
	return postReceipt("login-status", map[string]any{"profile_id": id, "started": started})
}

func (a *App) keyPouchGPTLoginTargetAvailable(id string) bool {
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	return a.keyPouchGPTLoginTargetAvailableLocked(id)
}

func (a *App) keyPouchGPTLoginTargetAvailableLocked(id string) bool {
	m := a.browserMgr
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

const (
	gptLoginDebugWait    = 20 * time.Second
	gptLoginStartTimeout = 45 * time.Second
)

func (a *App) startKeyPouchGPTLogin(ctx context.Context, id, ticket string, load func() (localGPTCredential, error)) error {
	m := a.browserMgr
	m.Mutex.Lock()
	p := m.Profiles[id]
	if p == nil || p.DeletedAt != "" || !p.Running || p.DebugPort <= 0 || !a.uniqueGPTProfileDirLocked(p) {
		m.Mutex.Unlock()
		return errGPTCredentialTarget
	}
	port := p.DebugPort
	profileDir := m.ResolveUserDataDir(p)
	m.Mutex.Unlock()
	if snapshot, _ := a.waitForBrowserDebugReady(id, port, gptLoginDebugWait); snapshot == nil || !snapshot.DebugReady || snapshot.DebugPort != port {
		return errGPTCredentialTarget
	}
	extDir := a.resolveAppPath(filepath.Join("data", keyPouchExtensionDirectory))
	if err := browser.VerifyKeyPouchGPTFiles(extDir); err != nil {
		return err
	}
	if warning := a.ensureProfileExtensionsLoaded(id, port, []string{extDir}); warning != "" {
		logger.New("KeyPouch").Warn("目标实例补加载「登录 GPT」扩展未完成",
			logger.F("profile_id", id),
			logger.F("warning", warning),
		)
	}
	ctx, cancel := context.WithTimeout(ctx, gptLoginStartTimeout)
	defer cancel()
	return launchGPTSession(ctx, port, profileDir, extDir, ticket, load)
}
