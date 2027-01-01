package backend

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"ant-chrome/backend/internal/keydesk"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/logger"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// This projection is internal to Ant. In particular the webview cannot supply
// an arbitrary profile ID, site, directory, or credentials to the launcher.
type desktopProfileRecord keydesk.Profile

type desktopProfileStore interface {
	desktopProfile(int64) (desktopProfileRecord, error)
	desktopBind(int64, string, string) error
	desktopLinks() (map[int64]string, error)
}

type desktopProfileAction int

const (
	desktopRefresh desktopProfileAction = iota
	desktopCreate
	desktopOpen
)

var (
	errDesktopProfileConflict = errors.New("账号与本机实例的关联有冲突，请先核对账号、名称和本机凭据")
	errDesktopProfileMissing  = errors.New("关联的实例不可用，请先从实例回收站恢复")
	errDesktopProfileChanged  = errors.New("账号或授权已变化，请刷新后重试")
	errDesktopProfileStorage  = errors.New("无法读取或保存本机实例及凭据")
	errDesktopBatchStopped    = errors.New("已停止后续打开")
)

func (rec desktopProfileRecord) conflictError() error {
	if rec.SyncConflict {
		return fmt.Errorf("账号 #%d 有未处理的同步冲突。请在「同步中心 → 冲突处理」核对版本，保存后重试", rec.ID)
	}
	if rec.Conflict {
		return errDesktopProfileConflict
	}
	return nil
}

func (rec desktopProfileRecord) recheck(ctx context.Context, store desktopProfileStore) error {
	latest, err := store.desktopProfile(rec.ID)
	if err != nil || ctx.Err() != nil || latest.UID != rec.UID || latest.Site != rec.Site || latest.ID != rec.ID {
		return errDesktopProfileChanged
	}
	if err := latest.conflictError(); err != nil {
		return err
	}
	if latest != rec {
		return errDesktopProfileChanged
	}
	return nil
}

func (a *App) KeyDesktopCreate(id int64) error {
	return a.applyDesktopProfile(a, id, desktopCreate, a.confirmDesktopProfile)
}

func (a *App) KeyDesktopOpen(id int64) error {
	return a.applyDesktopProfile(a, id, desktopOpen, a.confirmDesktopProfile)
}

type desktopBatchWorkspaceKey struct{}

func (a *App) KeyDesktopBeginBatch() (string, error) {
	workspace := captureBrowserWorkspace()
	return a.keyDesktop().BeginOpenBatch(func(ctx context.Context) context.Context {
		return context.WithValue(ctx, desktopBatchWorkspaceKey{}, workspace)
	})
}

func (a *App) KeyDesktopOpenBatch(id int64, batch string) error {
	ctx := a.keyDesktop().OpenBatchContext(batch)
	if ctx == nil {
		return errDesktopBatchStopped
	}
	return a.applyDesktopProfileContext(ctx, a, id, desktopOpen, a.confirmDesktopProfile)
}

func (a *App) KeyDesktopCancelBatch(batch string) {
	a.keyDesktop().CancelOpenBatch(batch)
}

func (a *App) refreshDesktopProfile(id int64) error {
	return a.applyDesktopProfile(a, id, desktopRefresh, nil)
}

func (a *App) confirmDesktopProfile(ctx context.Context, c keyPouchOpenClaim) bool {
	if a.ctx == nil {
		return false
	}
	choice, err := keyPouchDialog(ctx, runtime.MessageDialogOptions{
		Type: runtime.QuestionDialog, Title: "关联已有 Ant 实例",
		Message: "将本机已有实例「" + c.Email + "」关联到此账号，保存本机凭据并加入「" + c.GroupName + "」分组？原有分组和浏览器数据会保留。",
		Buttons: []string{"Yes", "No"}, DefaultButton: "No", CancelButton: "No",
	})
	return err == nil && ctx.Err() == nil && strings.EqualFold(choice, "Yes")
}

func (a *App) applyDesktopProfile(store desktopProfileStore, id int64, action desktopProfileAction, confirm func(context.Context, keyPouchOpenClaim) bool) error {
	return a.applyDesktopProfileContext(context.Background(), store, id, action, confirm)
}

type desktopLaunch struct {
	ctx       context.Context
	profileID string
	record    desktopProfileRecord
	directory string
}

type desktopOpenTarget struct {
	batch           context.Context
	name, directory string
	reusedReady     browserRuntimeDetection
}

func (a *App) applyDesktopProfileContext(batch context.Context, store desktopProfileStore, id int64, action desktopProfileAction, confirm func(context.Context, keyPouchOpenClaim) bool) error {
	var workspace browserWorkspace
	if action == desktopOpen {
		var fromBatch bool
		workspace, fromBatch = batch.Value(desktopBatchWorkspaceKey{}).(browserWorkspace)
		if !fromBatch {
			workspace = captureBrowserWorkspace()
		}
	}
	var launch desktopLaunch
	if err := a.prepareDesktopProfile(batch, store, id, action, confirm, &launch); err != nil || action != desktopOpen {
		return err
	}
	// A full running-instance limit must not block another account's
	// preparation, focusing a running window, stopping or changing sites.
	release, _ := a.acquireInstanceLaunchSlotContext(batch, launch.profileID)
	reused, err := a.startDesktopProfile(batch, store, launch, workspace)
	if err != nil {
		release()
		return err
	}
	// The process owns its slot until it stops, even if focus fails.
	if reason := a.focusKeyPouchWindowInWorkspace(launch.ctx, launch.profileID, keypouch.DesktopFocus, workspace); reason != "" {
		return desktopProfileFailure(reason)
	}
	if reused.DebugPort > 0 {
		// An already-running browser may need the explicit Open above to
		// restore its first window. Repair without activating another tab.
		a.republishDesktopGPT(batch, store, launch, reused)
	}
	return nil
}

func (a *App) startDesktopProfile(batch context.Context, store desktopProfileStore, launch desktopLaunch, workspace browserWorkspace) (browserRuntimeDetection, error) {
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	if err := a.verifyDesktopLaunchLocked(batch, store, launch); err != nil {
		return browserRuntimeDetection{}, err
	}
	target := &desktopOpenTarget{batch: batch, name: launch.record.Email, directory: launch.directory}
	_, err := a.startBrowserInstanceWithInput(browserStartInput{
		ProfileID:   launch.profileID,
		desktopOpen: target,
		workspace:   workspace,
	})
	if err != nil {
		if errors.Is(err, errDesktopProfileChanged) {
			return browserRuntimeDetection{}, err
		}
		if batch.Err() != nil {
			return browserRuntimeDetection{}, errDesktopBatchStopped
		}
		return browserRuntimeDetection{}, desktopProfileFailure("open_failed")
	}
	return target.reusedReady, nil
}

// The account can change while waiting for admission or its window.
func (a *App) verifyDesktopLaunchLocked(batch context.Context, store desktopProfileStore, launch desktopLaunch) error {
	if batch.Err() != nil {
		return errDesktopBatchStopped
	}
	a.runtimeMu.RLock()
	stopped := a.runtimeStopped || a.backgroundTasksBlocked
	a.runtimeMu.RUnlock()
	rec := launch.record
	if stopped || launch.ctx.Err() != nil || rec.Site != a.keyPouchSite() {
		return errDesktopProfileChanged
	}
	links, err := store.desktopLinks()
	if err != nil || links[rec.ID] != launch.profileID || desktopProfileTaken(links, rec.ID, launch.profileID) {
		return errDesktopProfileConflict
	}
	return rec.recheck(launch.ctx, store)
}

func (a *App) republishDesktopGPT(batch context.Context, store desktopProfileStore, launch desktopLaunch, reused browserRuntimeDetection) {
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	if a.verifyDesktopLaunchLocked(batch, store, launch) != nil {
		return
	}
	ref := localGPTCredential{Site: launch.record.Site, RecordID: launch.record.ID, Email: launch.record.Email}
	if ref.Validate() != nil {
		return
	}
	m := a.browserMgr
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	p := m.Profiles[launch.profileID]
	if p == nil || p.DeletedAt != "" || !p.Running || !p.DebugReady || p.Pid != reused.PID || p.DebugPort != reused.DebugPort ||
		p.ProfileName != ref.Email || m.ResolveUserDataDir(p) != launch.directory || !a.uniqueGPTProfileDirLocked(p) {
		return
	}
	credential, err := a.readLocalGPTCredential(p.ProfileId)
	if err == nil {
		if credential == nil || credential.Site != ref.Site || credential.RecordID != ref.RecordID || credential.Email != ref.Email {
			err = errDesktopProfileChanged
		} else {
			err = a.ensureGPTCredentialLocked(batch, p, m.ProfileExtensionLoadPaths(p), credential)
		}
	}
	if batch.Err() != nil {
		return
	}
	warnings := slices.DeleteFunc(strings.Split(p.RuntimeWarning, "；"), func(warning string) bool {
		return warning == gptSessionStartupWarning
	})
	if err != nil {
		logger.New("KeyPouch").Warn("打开运行中的实例时未能恢复 GPT 登录凭据",
			logger.F("profile_id", p.ProfileId), logger.F("error", err.Error()))
		warnings = append(warnings, gptSessionStartupWarning)
	}
	if warning := joinBrowserStartWarnings(warnings...); p.RuntimeWarning != warning {
		p.RuntimeWarning = warning
		a.emitBrowserInstanceUpdated(p)
	}
}

func (a *App) prepareDesktopProfile(batch context.Context, store desktopProfileStore, id int64, action desktopProfileAction, confirm func(context.Context, keyPouchOpenClaim) bool, launch *desktopLaunch) error {
	if id <= 0 || a == nil || a.browserMgr == nil || a.browserMgr.ProfileDAO == nil || a.browserMgr.GroupDAO == nil {
		return errors.New("账号或实例管理器不可用")
	}
	// Serialize with site switching, signed opens, pairing and local rebinds.
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	if batch.Err() != nil {
		return errDesktopBatchStopped
	}
	a.runtimeMu.RLock()
	ctx, stopped := a.ctx, a.runtimeStopped || a.backgroundTasksBlocked
	a.runtimeMu.RUnlock()
	if stopped || ctx != nil && ctx.Err() != nil {
		return errors.New("应用正在关闭或维护")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	links, err := store.desktopLinks()
	if err != nil {
		return err
	}
	bound := links[id]
	if action == desktopRefresh && bound == "" {
		return nil
	}
	rec, err := store.desktopProfile(id)
	if err != nil {
		return err
	}
	if rec.Deleted {
		if action == desktopRefresh {
			return nil
		}
		return errors.New("请先恢复已删除的账号")
	}
	if err := rec.conflictError(); err != nil {
		return err
	}
	if rec.ID != id || rec.UID == "" || rec.Site == "" || rec.Site != a.keyPouchSite() ||
		rec.Email == "" || strings.TrimSpace(rec.Email) != rec.Email || rec.Email == keyPouchTemplate ||
		strings.ContainsAny(rec.Email, "\r\n\t\x00") || strings.TrimSpace(rec.GroupName) == "" {
		return errDesktopProfileChanged
	}
	native, err := keypouch.DesktopLinks(a.appRoot, rec.Site)
	if err != nil {
		return errDesktopProfileStorage
	}
	// Both old signed opens and offline-created records use this stable ID.
	// A synced link cannot grant authority over an unrelated local profile.
	profileID := native.ProfileID(id)
	if profileID == "" {
		profileID = keyPouchProfileID(rec.Site, id)
	}
	if !keyPouchLocalID.MatchString(profileID) || (bound != "" && bound != profileID) ||
		!native.Available(id, profileID) || desktopProfileTaken(links, id, profileID) {
		return errDesktopProfileConflict
	}
	c := keyPouchOpenClaim{RecordID: id, Email: rec.Email, GroupID: rec.GroupID, GroupName: rec.GroupName}
	m := a.browserMgr
	m.InitData()
	if bound == "" {
		// Legacy profiles have no UID. Only reuse the deterministic ID for
		// the same visible account, never rename by numeric ID alone.
		profiles, err := m.ProfileDAO.List()
		if err != nil {
			return errDesktopProfileStorage
		}
		found := false
		for _, p := range profiles {
			if p.ProfileId == profileID {
				found = true
				if p.ProfileName != rec.Email {
					return errDesktopProfileConflict
				}
			}
			if !strings.EqualFold(p.ProfileName, rec.Email) {
				continue
			}
			previous, reason := a.keyPouchProfileCredentialEmail(p.ProfileId, rec.Site, rec.ID)
			m.Mutex.Lock()
			unique := a.uniqueGPTProfileDirLocked(p)
			m.Mutex.Unlock()
			if reason != "" || !unique || previous != "" && previous != rec.Email || desktopProfileTaken(links, id, p.ProfileId) {
				return errDesktopProfileConflict
			}
		}
		if !found {
			if native.ProfileID(id) != "" {
				return errDesktopProfileMissing
			}
			var reason string
			var recheckErr error
			profileID, reason = a.keyPouchProfileWithContext(ctx, rec.Site, c, native, func() bool {
				if confirm == nil || !confirm(ctx, c) {
					return false
				}
				// The user can switch accounts or edit this record while the
				// native dialog is open. The native resolver rechecks the profile.
				recheckErr = rec.recheck(ctx, store)
				return recheckErr == nil && batch.Err() == nil
			})
			if batch.Err() != nil && reason != "" {
				return errDesktopBatchStopped
			}
			if recheckErr != nil {
				return recheckErr
			}
			if reason != "" {
				return desktopProfileFailure(reason)
			}
		}
	}
	if err := rec.recheck(ctx, store); err != nil {
		return err
	}
	if bound == "" {
		if desktopProfileTaken(links, id, profileID) {
			return errDesktopProfileConflict
		}
		if err := store.desktopBind(id, rec.UID, profileID); err != nil {
			return err
		}
	}
	*launch = desktopLaunch{ctx: ctx, profileID: profileID, record: rec}
	return a.updateDesktopProfile(launch, c)
}

func desktopProfileTaken(links map[int64]string, id int64, profileID string) bool {
	for other, profile := range links {
		if other != id && profile == profileID {
			return true
		}
	}
	return false
}

// The lock must span the pending-secret check and the rename. An extension
// can stage a password for writeback without holding keyPouchActionMu.
func (a *App) updateDesktopProfile(launch *desktopLaunch, claim keyPouchOpenClaim) error {
	ctx, rec, profileID := launch.ctx, launch.record, launch.profileID
	m := a.browserMgr
	m.Mutex.Lock()
	var updated *BrowserProfile
	defer func() {
		m.Mutex.Unlock()
		a.emitBrowserInstanceUpdated(updated)
	}()
	p, err := m.ProfileDAO.GetById(profileID)
	if err != nil || p == nil || p.DeletedAt != "" {
		return errDesktopProfileMissing
	}
	if current := m.Profiles[profileID]; current != nil {
		if current.ProfileName != p.ProfileName || current.UserDataDir != p.UserDataDir || current.DeletedAt != "" {
			return errDesktopProfileConflict
		}
		p = current
	}
	if !a.uniqueGPTProfileDirLocked(p) {
		return errDesktopProfileConflict
	}
	launch.directory = m.ResolveUserDataDir(p)
	for _, other := range m.Profiles {
		if other != nil && other.ProfileId != profileID && strings.EqualFold(other.ProfileName, rec.Email) {
			return errDesktopProfileConflict
		}
	}
	old, err := a.readLocalGPTCredential(profileID)
	if err != nil {
		return errDesktopProfileStorage
	}
	oldOutlook, err := keypouch.ReadLocalOutlookCredential(a.appRoot, profileID)
	if err != nil {
		return errDesktopProfileStorage
	}
	if old != nil && (old.Site != rec.Site || old.RecordID != rec.ID || old.Email != p.ProfileName) ||
		oldOutlook != nil && (oldOutlook.Site != rec.Site || oldOutlook.RecordID != rec.ID || oldOutlook.RecordEmail != p.ProfileName) {
		return errDesktopProfileConflict
	}
	if p.ProfileName != rec.Email {
		if old == nil && oldOutlook == nil {
			return errDesktopProfileConflict
		}
		if old != nil && old.LoginSecretsPending {
			return errors.New("本机密码或 2FA 尚未写回，请完成同步后再改名")
		}
	}
	gpt := localGPTCredential{Site: rec.Site, RecordID: rec.ID, Email: rec.Email, Password: rec.Password, TOTPSecret: rec.TOTPSecret, RawInfo: rec.RawInfo}
	if old != nil && old.Email == rec.Email {
		gpt = keepPendingLocalGPTSecrets(old, gpt)
	}
	// Plain usernames can use an Ant instance. They cannot be passed to the
	// existing email-only credential vault.
	emailAccount := (localGPTCredential{Site: rec.Site, RecordID: rec.ID, Email: rec.Email}).Validate() == nil
	if !emailAccount && (old != nil || oldOutlook != nil) || emailAccount && gpt.Validate() != nil {
		return errDesktopProfileConflict
	}
	var outlook *keypouch.LocalOutlookCredential
	if emailAccount && rec.OutlookEmail != "" && rec.OutlookPassword != "" {
		outlook = &keypouch.LocalOutlookCredential{Site: rec.Site, RecordID: rec.ID, RecordEmail: rec.Email,
			Email: rec.OutlookEmail, Password: rec.OutlookPassword, EmailCodeURL: rec.EmailCodeURL}
		if outlook.Validate() != nil {
			return errors.New("Outlook 凭据格式无效，请核对邮箱和接码网址")
		}
	}
	var reason string
	updated, reason = a.updateKeyPouchBoundProfileLocked(ctx, rec.Site, claim, p)
	if reason != "" {
		return desktopProfileFailure(reason)
	}
	if emailAccount {
		if err := a.saveLocalGPTCredential(profileID, gpt); err != nil {
			return errDesktopProfileStorage
		}
	}
	if outlook != nil {
		if err := keypouch.SaveLocalOutlookCredential(a.appRoot, profileID, *outlook); err != nil {
			return errDesktopProfileStorage
		}
	}
	return nil
}

func desktopProfileFailure(reason string) error {
	switch reason {
	case "profile_unavailable":
		return errDesktopProfileMissing
	case "profile_conflict":
		return errDesktopProfileConflict
	case "template_missing":
		return errors.New("请先从实例回收站恢复 KeyPouch 实例模板")
	case "group_unavailable", "group_conflict":
		return errors.New("本机分组不可用或重名，请先核对实例分组")
	case "cancelled":
		return errors.New("已取消关联或账号已变化")
	case "create_failed":
		return errors.New("本机实例创建失败")
	case "open_failed":
		return errors.New("未能启动实例，请检查浏览器内核和实例配置")
	case "focus_failed":
		return errors.New("实例已启动，未能将窗口切到前台")
	default:
		return errDesktopProfileStorage
	}
}

func (a *App) KeyDesktopRunning() ([]int64, error) {
	links, err := a.desktopLinks()
	if err != nil {
		return nil, err
	}
	return a.desktopRunning(links)
}

func (a *App) desktopRunning(links map[int64]string) ([]int64, error) {
	ids := make([]string, 0, len(links))
	for _, id := range links {
		if keyPouchLocalID.MatchString(id) {
			ids = append(ids, id)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	live, err := a.keyPouchRuntimeSnapshot(ctx, ids, keyPouchRunningDirs)
	if err != nil {
		return nil, err
	}
	running := make([]int64, 0, len(live))
	for record, id := range links {
		if live[id] {
			running = append(running, record)
		}
	}
	slices.Sort(running)
	return running, nil
}

func (a *App) KeyDesktopLink(link string) error {
	if !IsKeyPouchLink(link) {
		return errors.New("KeyPouch 操作链接无效")
	}
	if a == nil || a.ctx == nil || a.ctx.Err() != nil || a.browserMgr == nil {
		return errors.New("应用尚未就绪")
	}
	HandleKeyPouchLink(a, link, keypouch.DesktopFocus)
	return nil
}

func (a *App) KeyDesktopExport(name, content string) error {
	if a == nil || a.ctx == nil || a.ctx.Err() != nil {
		return errors.New("应用尚未就绪")
	}
	ext := strings.ToLower(filepath.Ext(name))
	if (ext != ".txt" && ext != ".csv") || strings.ContainsAny(name, "/\\:\r\n\x00") || name != filepath.Base(name) {
		return errors.New("导出文件名无效")
	}
	path, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title: "保存 KeyPouch 明文导出文件，请妥善保管", DefaultFilename: name,
		Filters: []runtime.FileFilter{{DisplayName: "KeyPouch 导出文件", Pattern: "*" + ext}},
	})
	if err != nil {
		return errors.New("无法打开保存对话框")
	}
	if path == "" || a.ctx.Err() != nil {
		return errors.New("已取消导出")
	}
	if filepath.Ext(path) == "" {
		path += ext
		// The dialog could not have asked to overwrite this derived path.
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return errors.New("同名导出文件已存在，请选择其他文件名")
		}
	}
	if !strings.EqualFold(filepath.Ext(path), ext) {
		return errors.New("请保留原导出文件扩展名")
	}
	if err := saveDesktopExport(path, content); err != nil {
		return errors.New("无法保存导出文件，请检查保存路径和权限")
	}
	return nil
}

func saveDesktopExport(path, content string) error {
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("无效导出目标")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".keypouch-export-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(content)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}
