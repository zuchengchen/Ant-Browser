package backend

import (
	"context"
	"errors"
	"io"
	"net/mail"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/logger"
)

type outlookHandoffFailure string

const (
	errOutlookTarget            outlookHandoffFailure = "target"
	errOutlookWorker            outlookHandoffFailure = "worker_ready"
	errOutlookCredentialRequest outlookHandoffFailure = "credential_request"
	errOutlookCredential        outlookHandoffFailure = "credential_validation"
	errOutlookVault             outlookHandoffFailure = "credential_storage"
	errOutlookSession           outlookHandoffFailure = "session_storage"
)

func (failure outlookHandoffFailure) Error() string { return string(failure) }

// The local account can select a recovery address for toolbar-initiated logins.
func localOutlookAutoNextEmail() string {
	configDir, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	path := filepath.Join(configDir, "ant-browser", "outlook-auto-next-email")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	const maxEmailBytes = 254
	const maxFileBytes = maxEmailBytes + 2 // Allow a final CRLF.
	data, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err != nil || len(data) > maxFileBytes {
		return ""
	}
	email := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
	if len(email) > maxEmailBytes || strings.ContainsAny(email, "\r\n") {
		return ""
	}
	address, err := mail.ParseAddress(email)
	if err != nil || address.Name != "" || address.Address != email {
		return ""
	}
	return email
}

// Both signed opens and ordinary browser restarts can stage a snapshot. Only
// the extension's toolbar listener opens Outlook or submits a sign-in form.
func (a *App) withOutlookHandoffLocked(ctx context.Context, p *BrowserProfile, paths []string, allowUnloaded bool, apply func(gptSessionCall, string, string, string) error) error {
	if p == nil || p.DeletedAt != "" || p.DebugPort <= 0 || !a.uniqueGPTProfileDirLocked(p) {
		return errOutlookTarget
	}
	dir := a.resolveAppPath(filepath.Join("data", "extensions", browser.OutlookLoginExtensionID))
	if !slices.ContainsFunc(paths, func(path string) bool { return sameGPTDirectory(path, dir) }) ||
		browser.VerifyOutlookLoginFiles(dir) != nil {
		return errOutlookTarget
	}
	profileDir := a.browserMgr.ResolveUserDataDir(p)
	err := withBuiltinExtensionPage(ctx, p.DebugPort, profileDir, dir, "handoff.html", allowUnloaded, false, nil, func(page gptSessionCall, objectID, root string) error {
		if root != "chrome-extension://"+browser.OutlookLoginExtensionID+"/" {
			return errOutlookTarget
		}
		return apply(page, objectID, profileDir, dir)
	})
	if errors.Is(err, errGPTCredentialTarget) {
		return errOutlookTarget
	}
	return err
}

func stageOutlookCredential(page gptSessionCall, objectID, profileDir, dir string, c *keypouch.LocalOutlookCredential) error {
	if err := rememberOutlookSessionExtension(profileDir, dir); err != nil {
		return errOutlookSession
	}
	const stage = `async function (email, password, autoNextEmail, emailCodeURL) {
		const {stageOutlookLogin} = await import(chrome.runtime.getURL('login.js'))
		return await stageOutlookLogin(email, password, autoNextEmail, emailCodeURL) === true
	}`
	args := []map[string]any{{"value": c.Email}, {"value": c.Password}, {"value": localOutlookAutoNextEmail()}, {"value": c.EmailCodeURL}}
	if !callExtensionHandoff(page, objectID, stage, args) {
		return errOutlookSession
	}
	return nil
}

func (a *App) publishOutlookCredentialLocked(ctx context.Context, p *BrowserProfile, paths []string, c *keypouch.LocalOutlookCredential) error {
	if c != nil && (p == nil || c.RecordEmail != p.ProfileName || c.Validate() != nil) {
		return errOutlookCredential
	}
	outlookCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	err := a.withOutlookHandoffLocked(outlookCtx, p, paths, c == nil, func(page gptSessionCall, objectID, profileDir, dir string) error {
		if c != nil {
			return stageOutlookCredential(page, objectID, profileDir, dir, c)
		}
		if !callExtensionHandoff(page, objectID, `async function () { await this.remove(['antOutlookLogin', 'outlookRecoveryNextEmail']); return true }`, []map[string]any{}) {
			return errOutlookSession
		}
		return nil
	})
	if err != nil {
		return err
	}
	if c == nil {
		if err := a.clearChatGPTRebindMailboxLocked(ctx, p); err != nil {
			// The Outlook slot was already removed. Keep the marker for a
			// retry, and let a failed rename restore its original assignment.
			return errors.Join(errOutlookSession, err)
		}
		return forgetOutlookSessionExtension(a.browserMgr.ResolveUserDataDir(p))
	}
	if rebindErr := a.publishChatGPTRebindLocked(ctx, p, paths, c); rebindErr != nil {
		logger.New("KeyPouch").Warn("换绑 Outlook 凭据未写入扩展", logger.F("error", rebindErr.Error()))
	}
	return nil
}

func (a *App) syncKeyPouchOutlookCredential(ctx context.Context, device *keypouch.Device, path, site string, claim keyPouchOpenClaim, id string) error {
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	p := m.Profiles[id]
	if p == nil || p.ProfileId != id || !p.Running || p.ProfileName != claim.Email {
		return errOutlookTarget
	}
	paths := m.ProfileExtensionLoadPaths(p)
	outlookCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var email string
	err := a.withOutlookHandoffLocked(outlookCtx, p, paths, false, func(page gptSessionCall, objectID, profileDir, dir string) error {
		const ready = `async function () {
			const {waitForOutlookLoginWorker} = await import(chrome.runtime.getURL('login.js'))
			return await waitForOutlookLoginWorker() === true
		}`
		if !callExtensionHandoff(page, objectID, ready, []map[string]any{}) {
			return errOutlookWorker
		}
		input := map[string]any{"profile_id": id, "record_id": claim.RecordID, "email": claim.Email}
		var response struct {
			RecordID     int64  `json:"record_id"`
			Email        string `json:"outlook_email"`
			Password     string `json:"password"`
			EmailCodeURL string `json:"email_code_url"`
		}
		if err := device.Post(outlookCtx, path+"outlook-credentials", input, &response); err != nil {
			return errOutlookCredentialRequest
		}
		c := keypouch.LocalOutlookCredential{
			Site: site, RecordID: response.RecordID, RecordEmail: claim.Email,
			Email: response.Email, Password: response.Password, EmailCodeURL: response.EmailCodeURL,
		}
		if c.RecordID != claim.RecordID || c.Validate() != nil {
			return errOutlookCredential
		}
		if err := keypouch.SaveLocalOutlookCredential(a.appRoot, id, c); err != nil {
			return errOutlookVault
		}
		if err := stageOutlookCredential(page, objectID, profileDir, dir, &c); err != nil {
			return err
		}
		email = c.Email
		return nil
	})
	if err != nil {
		return err
	}
	err = a.publishChatGPTRebindOutlookEmailLocked(ctx, p, paths, email, false)
	a.reportOutlookPanelSyncLocked(p, err)
	if err == nil {
		if restage := a.restageChatGPTRebindLocked(ctx, p, paths); restage != nil {
			logger.New("KeyPouch").Warn("换绑 Outlook 凭据未写入扩展", logger.F("error", restage.Error()))
		}
	}
	return nil
}

func (a *App) reportOutlookPanelSyncLocked(p *BrowserProfile, err error) {
	const warning = "Outlook 邮箱已同步到本机，未能更新「换绑 Outlook」面板的邮箱显示"
	parts := strings.Split(p.RuntimeWarning, "；")
	index := slices.Index(parts, warning)
	if err != nil {
		logger.New("KeyPouch").Warn(warning, logger.F("profile_id", p.ProfileId), logger.F("error", err.Error()))
		if index < 0 {
			a.appendProfileRuntimeWarningLocked(p.ProfileId, p, warning)
			a.emitBrowserInstanceUpdated(p)
		}
	} else if index >= 0 {
		p.RuntimeWarning = strings.Join(slices.Delete(parts, index, index+1), "；")
		a.emitBrowserInstanceUpdated(p)
	}
}

// Called under the manager lock before renaming or refreshing a bound record.
// Retire the live slot first so a retained Chromium cannot use a removed
// assignment. A failed database rename can restore the preceding snapshot.
func (a *App) retireKeyPouchOutlookLocked(ctx context.Context, p *BrowserProfile, site string, claim keyPouchOpenClaim, paths []string) (func() error, error) {
	old, err := keypouch.ReadLocalOutlookCredential(a.appRoot, p.ProfileId)
	if err != nil {
		return nil, err
	}
	if old != nil {
		if old.Site != site || old.RecordID != claim.RecordID {
			return nil, errOutlookTarget
		}
		if old.RecordEmail == claim.Email && claim.outlookSync() == nil {
			return nil, nil
		}
	}
	dir := a.browserMgr.ResolveUserDataDir(p)
	extension, err := outlookSessionExtension(dir)
	if err != nil || old == nil && extension == "" {
		return nil, err
	}
	if !a.uniqueGPTProfileDirLocked(p) {
		return nil, errOutlookTarget
	}
	port, err := a.keyPouchCredentialSessionPortLocked(ctx, p, dir, errOutlookSessionRecovery)
	if err != nil {
		return nil, err
	}
	candidate := *p
	candidate.DebugPort = port
	restore := func() error {
		if err := keypouch.SaveLocalOutlookCredential(a.appRoot, p.ProfileId, *old); err != nil {
			return err
		}
		if candidate.DebugPort == 0 || candidate.ProfileName != old.RecordEmail {
			return nil
		}
		restoreCtx := context.WithoutCancel(ctx)
		if extension != "" {
			if err := a.publishOutlookCredentialLocked(restoreCtx, &candidate, []string{extension}, old); err != nil {
				return err
			}
		}
		err := a.publishChatGPTRebindOutlookEmailLocked(restoreCtx, &candidate, paths, old.Email, true)
		a.reportOutlookPanelSyncLocked(p, err)
		return err
	}
	if port != 0 {
		if extension == "" {
			// Older launches could populate the rebind panel with only its
			// own extension selected, leaving no Outlook login marker.
			err = a.clearChatGPTRebindMailboxLocked(ctx, &candidate)
		} else {
			err = a.publishOutlookCredentialLocked(ctx, &candidate, []string{extension}, nil)
		}
		if err != nil {
			// The key may already be gone even though the storage reply or
			// marker unlink failed. A failed rename keeps the old account.
			var markerErr *os.PathError
			if old != nil && old.RecordEmail != claim.Email && (errors.Is(err, errOutlookSession) || errors.As(err, &markerErr)) {
				err = errors.Join(err, restore())
			}
			return nil, err
		}
	} else if extension != "" {
		if err := forgetOutlookSessionExtension(dir); err != nil {
			return nil, err
		}
	}
	if old == nil {
		a.reportOutlookPanelSyncLocked(p, nil)
		return nil, nil
	}
	if err := keypouch.RemoveLocalOutlookCredential(a.appRoot, p.ProfileId); err != nil {
		return nil, errors.Join(err, restore())
	}
	a.reportOutlookPanelSyncLocked(p, nil)
	return restore, nil
}
