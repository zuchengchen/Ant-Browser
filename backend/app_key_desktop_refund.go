package backend

import (
	"context"
	"errors"
	"strings"

	"ant-chrome/backend/internal/keypouch"
)

const desktopRefundProfileName = "refund@gmail.com"

// The row supplies only a record ID. The local vault owns the account, and
// Ant owns the destination. Neither account-to-profile binding is changed.
func (a *App) KeyDesktopRefund(id int64) error {
	ctx, done, err := a.beginBackgroundTask()
	if err != nil {
		return err
	}
	defer done()
	return a.openDesktopRefund(ctx, a, id, keypouch.DesktopFocus)
}

type desktopRefundRequest struct {
	profileID, name, directory string
	uid                        string
	credential                 localGPTCredential
}

func (a *App) readDesktopRefund(store desktopProfileStore, id int64) (desktopRefundRequest, error) {
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	var req desktopRefundRequest
	rec, err := store.desktopProfile(id)
	if err != nil {
		return req, err
	}
	if rec.Deleted {
		return req, errors.New("请先恢复已删除的账号")
	}
	if rec.Conflict {
		return req, errDesktopProfileConflict
	}
	if rec.ID != id || rec.UID == "" || rec.Site != a.keyPouchSite() {
		return req, errDesktopProfileChanged
	}
	req.uid = rec.UID
	req.credential = localGPTCredential{Site: rec.Site, RecordID: id, Email: rec.Email, Password: rec.Password, TOTPSecret: rec.TOTPSecret}
	if err := req.credential.Validate(); err != nil {
		return req, err
	}
	req.profileID, err = a.keyPouchGPTLoginProfileID()
	if err != nil {
		return req, err
	}
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	// Never redirect an explicit selection, even if it has been deleted.
	if req.profileID == "" {
		for profileID, p := range m.Profiles {
			if p == nil || p.DeletedAt != "" || !strings.EqualFold(p.ProfileName, desktopRefundProfileName) {
				continue
			}
			if req.profileID != "" {
				return req, errors.New("有多个同名退款实例，请在系统设置中选择「GPT 登录实例」")
			}
			req.profileID = profileID
		}
		if req.profileID == "" {
			return req, errors.New("未找到本机 " + desktopRefundProfileName + " 实例，请在系统设置中选择「GPT 登录实例」")
		}
	}
	if !a.keyPouchGPTLoginTargetAvailableLocked(req.profileID) {
		return req, errors.New("GPT 登录实例不可用，请在系统设置中重新选择")
	}
	p := m.Profiles[req.profileID]
	req.name, req.directory = p.ProfileName, m.ResolveUserDataDir(p)
	return req, nil
}

func (a *App) openDesktopRefund(ctx context.Context, store desktopProfileStore, id int64, focus func(int) bool) error {
	if id <= 0 || a.browserMgr == nil || ctx.Err() != nil {
		return errDesktopProfileChanged
	}
	workspace := captureBrowserWorkspace()
	a.browserMgr.InitData()
	req, err := a.readDesktopRefund(store, id)
	if err != nil {
		return err
	}
	// Waiting for an instance slot or a cold browser can outlive the vault
	// session. Check both identities again before start and before handoff.
	recheck := func() (localGPTCredential, error) {
		current, err := a.readDesktopRefund(store, id)
		if err != nil || current != req || ctx.Err() != nil {
			return localGPTCredential{}, errDesktopProfileChanged
		}
		return current.credential, nil
	}
	release, queued := a.acquireInstanceLaunchSlotContext(ctx, req.profileID)
	if queued {
		if _, err := recheck(); err != nil {
			release()
			return err
		}
	}
	_, err = a.startBrowserInstanceWithInput(browserStartInput{
		ProfileID:   req.profileID,
		desktopOpen: &desktopOpenTarget{batch: ctx, name: req.name, directory: req.directory},
		workspace:   workspace,
	})
	if err != nil {
		release()
		return err
	}
	if reason := a.focusKeyPouchWindowInWorkspace(ctx, req.profileID, focus, workspace); reason != "" {
		return desktopProfileFailure(reason)
	}
	a.notifyKeyPouchRuntime()
	return a.startKeyPouchGPTLogin(ctx, req.profileID, recheck)
}
