package backend

import (
	"context"
	"path/filepath"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/logger"
)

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

func (a *App) startKeyPouchGPTLogin(ctx context.Context, id string, load func() (localGPTCredential, error)) error {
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
	return launchGPTSession(ctx, port, profileDir, extDir, load)
}
