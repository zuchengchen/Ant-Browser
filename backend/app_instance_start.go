package backend

import (
	"context"
	"errors"
	"time"
)

var errBrowserStartRuntimeStopped = errors.New("应用正在关闭，不能启动实例")

func (a *App) BrowserInstanceStart(profileId string) (*BrowserProfile, error) {
	return a.startBrowserInstanceForUser(profileId, captureBrowserWorkspace())
}

// BrowserFocusedWorkspace lets desktop callers capture the launch location
// before a proxy warmup or a sequence of starts.
func (a *App) BrowserFocusedWorkspace() string {
	return captureBrowserWorkspace().name
}

func (a *App) BrowserInstanceStartAtWorkspace(profileId string, workspaceName string, restart bool) (*BrowserProfile, error) {
	workspace := captureBrowserWorkspace()
	if workspaceName != "" {
		workspace.name = workspaceName
	}
	if restart {
		return a.restartBrowserInstance(profileId, workspace)
	}
	return a.startBrowserInstanceForUser(profileId, workspace)
}

func (a *App) startBrowserInstanceForUser(profileID string, workspace browserWorkspace) (*BrowserProfile, error) {
	profile, err := a.startBrowserInstanceWithAdmission(browserStartInput{ProfileID: profileID, workspace: workspace})
	if err != nil || profile == nil || !usesCompactTaskWindow(profile.LastLaunchArgs) || workspace.active() && !workspace.isFocused() {
		return profile, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	revealMinimizedTaskWindow(ctx, profile.DebugPort)
	return profile, nil
}

func shouldPreferVisibleWindowForStartWithParams(startURLs []string) bool {
	return len(normalizeNonEmptyStrings(startURLs)) > 0
}

// BrowserInstanceStartDirect 仅本次启动走直连，不落库修改实例代理配置。
func (a *App) BrowserInstanceStartDirect(profileId string) (*BrowserProfile, error) {
	return a.browserInstanceStartInternal(profileId, nil, nil, false, false, true, "", "")
}

// BrowserInstanceStartWithParams 通过额外参数启动实例（仅本次启动生效，不落库）
func (a *App) BrowserInstanceStartWithParams(profileId string, extraLaunchArgs []string, startURLs []string, skipDefaultStartURLs bool) (*BrowserProfile, error) {
	preferVisibleWindow := shouldPreferVisibleWindowForStartWithParams(startURLs)
	return a.browserInstanceStartInternal(profileId, extraLaunchArgs, startURLs, skipDefaultStartURLs, preferVisibleWindow, false, "", "")
}

func (a *App) browserInstanceStartAllowed() bool {
	if a == nil {
		return false
	}
	a.runtimeMu.RLock()
	defer a.runtimeMu.RUnlock()
	return !a.runtimeStopped
}

func (a *App) shouldAbortBrowserStartForShutdown() bool {
	if a == nil {
		return true
	}
	a.runtimeMu.RLock()
	runtimeStopped := a.runtimeStopped
	a.runtimeMu.RUnlock()
	return runtimeStopped && a.shouldStopRuntimeServicesOnShutdown()
}

func (a *App) browserInstanceStartInternal(profileId string, extraLaunchArgs []string, startURLs []string, skipDefaultStartURLs bool, preferVisibleWindow bool, forceDirectProxy bool, proxyId string, proxyConfig string) (*BrowserProfile, error) {
	input := newBrowserStartInput(profileId, extraLaunchArgs, startURLs, skipDefaultStartURLs, preferVisibleWindow, forceDirectProxy, proxyId, proxyConfig)
	input.workspace = captureBrowserWorkspace()
	return a.startBrowserInstanceWithAdmission(input)
}

func (a *App) browserInstanceStartFreshInternal(profileId string, extraLaunchArgs []string, startURLs []string, skipDefaultStartURLs bool, preferVisibleWindow bool, forceDirectProxy bool, proxyId string, proxyConfig string) (*BrowserProfile, error) {
	input := newBrowserStartInput(profileId, extraLaunchArgs, startURLs, skipDefaultStartURLs, preferVisibleWindow, forceDirectProxy, proxyId, proxyConfig)
	input.RejectExistingRuntime = true
	input.workspace = captureBrowserWorkspace()
	return a.startBrowserInstanceWithAdmission(input)
}

func (a *App) startBrowserInstanceWithAdmission(input browserStartInput) (*BrowserProfile, error) {
	if !a.browserInstanceStartAllowed() {
		return nil, errBrowserStartRuntimeStopped
	}
	release, _ := a.acquireInstanceLaunchSlot(input.ProfileID)
	admissionKept := false
	defer func() {
		if !admissionKept {
			release()
		}
	}()
	profile, err := a.startBrowserInstanceWithInput(input)
	if err != nil {
		return profile, err
	}
	// 启动成功（含已在运行被复用）后，名额保留至实例停止。
	admissionKept = true
	return profile, nil
}

func (a *App) startBrowserInstanceWithInput(input browserStartInput) (*BrowserProfile, error) {
	a.browserMgr.Mutex.Lock()
	defer a.browserMgr.Mutex.Unlock()
	if !a.browserInstanceStartAllowed() {
		return nil, errBrowserStartRuntimeStopped
	}

	profile, handled, err := a.resolveBrowserStartProfile(input)
	if err != nil {
		return profile, err
	}
	if handled {
		a.placeRunningBrowserWindows(input.workspace, profile)
		return profile, nil
	}

	plan, err := a.prepareBrowserStartPlan(input, profile)
	if err == errBrowserStartHandledByRecoveredRuntime {
		a.placeRunningBrowserWindows(input.workspace, profile)
		a.emitBrowserInstanceStarted(profile, true)
		return profile, nil
	}
	if err != nil {
		return profile, err
	}
	defer plan.releaseBridgeIfNeeded(a)

	return a.startBrowserProfileWithPlan(input, plan)
}

func (a *App) placeRunningBrowserWindows(workspace browserWorkspace, profile *BrowserProfile) {
	if !workspace.active() || profile == nil {
		return
	}
	workspace.placeWindows(profileWindowMarkerTarget{
		pid:         profile.Pid,
		debugPort:   profile.DebugPort,
		userDataDir: a.browserMgr.ResolveUserDataDir(profile),
	})
}
