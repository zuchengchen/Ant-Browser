package backend

import (
	"context"
	"errors"
	"strings"
	"time"

	"ant-chrome/backend/internal/keypouch"
)

const desktopRefundProfileName = "refund@gmail.com"

var errBackgroundWindowRequiresOpen = errors.New("请先打开对应实例，再继续后台任务")

// KeyDesktopRefund returns true when the verified account is waiting for an
// explicit click to open its configured instance.
func (a *App) KeyDesktopRefund(id int64) (needsOpen bool, err error) {
	ctx, done, err := a.beginBackgroundTask()
	if err != nil {
		return false, err
	}
	defer done()
	err = a.openDesktopRefund(ctx, a, id)
	if errors.Is(err, errBackgroundWindowRequiresOpen) {
		return true, nil
	}
	return false, err
}

func (a *App) KeyDesktopRefundProgress(id int64) error {
	ctx, done, err := a.beginBackgroundTask()
	if err != nil {
		return err
	}
	defer done()
	return a.showDesktopRefundProgress(ctx, a, id)
}

type desktopRefundProgress struct {
	id                               int64
	uid, site, email, profileID, dir string
	target                           gptSessionTarget
	waiting                          bool
}

func (req desktopRefundRequest) progress() desktopRefundProgress {
	return desktopRefundProgress{id: req.credential.RecordID, uid: req.uid, site: req.credential.Site,
		email: req.credential.Email, profileID: req.profileID, dir: req.directory}
}

func (a *App) showDesktopRefundProgress(ctx context.Context, store desktopProfileStore, id int64) error {
	if id <= 0 || a.browserMgr == nil || ctx.Err() != nil {
		return errDesktopProfileChanged
	}
	a.keyPouchActionMu.Lock()
	req, err := a.readDesktopRefundLocked(store, id)
	if err != nil {
		a.keyPouchActionMu.Unlock()
		return err
	}
	progress := a.desktopRefundProgress
	expected := req.progress()
	expected.target, expected.waiting = progress.target, progress.waiting
	if progress != expected || req.credential.Site != a.keyPouchSite() || !progress.waiting && progress.target.id == "" {
		a.keyPouchActionMu.Unlock()
		return errors.New("该账号的 GPT 登录进度已关闭或已变化")
	}
	if progress.waiting {
		a.keyPouchActionMu.Unlock()
		return a.startDesktopRefund(ctx, store, id, &progress)
	}
	defer a.keyPouchActionMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := progress.target.show(ctx); err != nil {
		return errors.New("无法打开该账号的 GPT 登录进度")
	}
	return nil
}

type desktopRefundRequest struct {
	profileID, name, directory string
	uid                        string
	credential                 localGPTCredential
}

func (a *App) readDesktopRefund(store desktopProfileStore, id int64) (desktopRefundRequest, error) {
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	return a.readDesktopRefundLocked(store, id)
}

func (a *App) readDesktopRefundLocked(store desktopProfileStore, id int64) (desktopRefundRequest, error) {
	var req desktopRefundRequest
	rec, err := store.desktopProfile(id)
	if err != nil {
		return req, err
	}
	if rec.Deleted {
		return req, errors.New("请先恢复已删除的账号")
	}
	if err := rec.conflictError(); err != nil {
		return req, err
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

func (a *App) desktopRefundHasOpenPage(ctx context.Context, req desktopRefundRequest) bool {
	m := a.browserMgr
	m.Mutex.Lock()
	port := 0
	if p := m.Profiles[req.profileID]; p != nil && p.Running {
		port = p.DebugPort
	}
	m.Mutex.Unlock()
	if port <= 0 {
		detection, ok := detectBrowserRuntimeByUserDataDir(req.directory)
		if !ok || !detection.DebugReady {
			return false
		}
		port = detection.DebugPort
	}
	pages, err := keyPouchPageIDs(ctx, port)
	return err == nil && len(pages) > 0
}

func (a *App) openDesktopRefund(ctx context.Context, store desktopProfileStore, id int64) error {
	return a.startDesktopRefund(ctx, store, id, nil)
}

func (a *App) startDesktopRefund(ctx context.Context, store desktopProfileStore, id int64, approved *desktopRefundProgress) error {
	if id <= 0 || a.browserMgr == nil || ctx.Err() != nil {
		return errDesktopProfileChanged
	}
	var workspace browserWorkspace
	if approved != nil {
		workspace = captureBrowserWorkspace()
	}
	a.browserMgr.InitData()
	req, err := a.readDesktopRefund(store, id)
	if err != nil {
		return err
	}
	if approved != nil {
		expected := req.progress()
		expected.waiting = true
		if *approved != expected {
			return errDesktopProfileChanged
		}
	}
	remember := func(target gptSessionTarget, waiting bool) error {
		a.keyPouchActionMu.Lock()
		defer a.keyPouchActionMu.Unlock()
		current, err := a.readDesktopRefundLocked(store, id)
		if err != nil || current != req || ctx.Err() != nil || approved != nil && a.desktopRefundProgress != *approved {
			return errDesktopProfileChanged
		}
		progress := req.progress()
		progress.target, progress.waiting = target, waiting
		a.desktopRefundProgress = progress
		if waiting {
			return errBackgroundWindowRequiresOpen
		}
		return nil
	}

	// Waiting for an instance slot or a cold browser can outlive the vault
	// session. Check both identities again before start and before handoff.
	recheck := func() (localGPTCredential, error) {
		a.keyPouchActionMu.Lock()
		defer a.keyPouchActionMu.Unlock()
		current, err := a.readDesktopRefundLocked(store, id)
		if err != nil || current != req || ctx.Err() != nil || approved != nil && a.desktopRefundProgress != *approved {
			return localGPTCredential{}, errDesktopProfileChanged
		}
		return current.credential, nil
	}
	release, queued := a.acquireInstanceLaunchSlotContext(ctx, req.profileID)
	if queued || approved != nil {
		if _, err := recheck(); err != nil {
			release()
			return err
		}
	}
	if approved == nil && backgroundTaskRequiresExistingWindow() && !a.desktopRefundHasOpenPage(ctx, req) {
		release()
		return remember(gptSessionTarget{}, true)
	}
	_, err = a.startBrowserInstanceWithInput(browserStartInput{
		ProfileID:   req.profileID,
		desktopOpen: &desktopOpenTarget{batch: ctx, name: req.name, directory: req.directory},
		background:  approved == nil,
		workspace:   workspace,
	})
	if err != nil {
		release()
		return err
	}
	if approved != nil {
		if _, err := recheck(); err != nil {
			return err
		}
		if reason := a.focusKeyPouchWindowInWorkspace(ctx, req.profileID, keypouch.DesktopFocus, workspace); reason != "" {
			return desktopProfileFailure(reason)
		}
	}
	target, err := a.startKeyPouchGPTLogin(ctx, req.profileID, recheck)
	if approved == nil && errors.Is(err, errBackgroundWindowRequiresOpen) {
		return remember(gptSessionTarget{}, true)
	}
	if err != nil {
		return err
	}
	if err := remember(target, false); err != nil {
		return err
	}
	if approved != nil && (!workspace.active() || workspace.isFocused()) {
		return a.showDesktopRefundProgress(ctx, store, id)
	}
	return nil
}
