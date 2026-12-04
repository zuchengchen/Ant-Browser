package backend

import (
	"context"
	"errors"
	"net/mail"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
)

var errOutlookLogin = errors.New("无法向此实例的内置 Outlook 扩展交付登录凭据")

func (a *App) startKeyPouchOutlookLogin(ctx context.Context, device *keypouch.Device, path, ticket string, claim keyPouchOpenClaim, id string) error {
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	p := m.Profiles[id]
	if p == nil || p.ProfileId != id || p.DeletedAt != "" || !p.Running || p.ProfileName != claim.Email || p.DebugPort <= 0 || !a.uniqueGPTProfileDirLocked(p) {
		return errOutlookLogin
	}
	dir := a.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
	if !slices.ContainsFunc(m.ProfileExtensionLoadPaths(p), func(path string) bool { return sameGPTDirectory(path, dir) }) {
		return errOutlookLogin
	}
	if err := browser.VerifyOutlookLoginFiles(dir); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return withBuiltinExtensionPage(ctx, p.DebugPort, m.ResolveUserDataDir(p), dir, "handoff.html", false, false, func(page gptSessionCall, objectID string) error {
		// Wait for Chromium to confirm the target profile and extension document before requesting the credentials.
		input := map[string]any{"profile_id": id, "record_id": claim.RecordID, "email": claim.Email}
		var credential struct {
			RecordID int64  `json:"record_id"`
			Email    string `json:"outlook_email"`
			Password string `json:"password"`
		}
		if err := device.Post(ctx, path+"outlook-credentials", input, &credential); err != nil {
			return err
		}
		email, err := mail.ParseAddress(credential.Email)
		if err != nil || email.Name != "" || email.Address != credential.Email || credential.RecordID != claim.RecordID || strings.TrimSpace(credential.Password) == "" {
			return errOutlookLogin
		}

		const launch = `async function (ticket, email, password) {
			const {startOutlookLogin} = await import(chrome.runtime.getURL('login.js'))
			return await startOutlookLogin(ticket, email, password) === true
		}`
		arguments := []map[string]any{{"value": ticket}, {"value": credential.Email}, {"value": credential.Password}}
		if !callExtensionHandoff(page, objectID, launch, arguments) {
			return errOutlookLogin
		}
		return nil
	})
}
