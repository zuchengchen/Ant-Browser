package backend

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
)

// The marker contains only the unpacked built-in's installation path. Keep it
// before publishing so a lost CDP reply or an Ant restart cannot hide a live
// session. A newly created Chromium process starts with empty storage.session.
const (
	gptSessionMarker     = ".ant-gpt-session"
	outlookSessionMarker = ".ant-outlook-session"
)

var errGPTSharedRuntime = errors.New("GPT 实例的数据目录或运行中的浏览器由多个配置使用，请为各实例设置独立目录并重新启动")
var errGPTSessionRecovery = errors.New("无法确认运行中实例的 GPT 登录凭据，请关闭该浏览器后重新启动实例")
var errOutlookSharedRuntime = errors.New("Outlook 实例的数据目录或运行中的浏览器由多个配置使用，请为各实例设置独立目录并重新启动")
var errOutlookSessionRecovery = errors.New("无法确认运行中实例的 Outlook 登录凭据，请关闭该浏览器后重新启动实例")

func gptSessionExtension(dir string) (string, error) {
	return readCredentialSessionExtension(dir, gptSessionMarker, filepath.Base(keyPouchExtensionDirectory), errGPTSessionRecovery)
}

func outlookSessionExtension(dir string) (string, error) {
	return readCredentialSessionExtension(dir, outlookSessionMarker, browser.OutlookLoginExtensionID, errOutlookSessionRecovery)
}

func readCredentialSessionExtension(dir, marker, extensionBase string, recoveryErr error) (string, error) {
	path := filepath.Join(dir, marker)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 32768 {
		return "", recoveryErr
	}
	data, err := os.ReadFile(path)
	extension := string(data)
	if err != nil || !filepath.IsAbs(extension) || filepath.Base(extension) != extensionBase {
		return "", recoveryErr
	}
	return extension, nil
}

func rememberGPTSessionExtension(dir, extension string) error {
	return rememberCredentialSessionExtension(dir, gptSessionMarker, extension, errGPTSessionRecovery)
}

func rememberOutlookSessionExtension(dir, extension string) error {
	return rememberCredentialSessionExtension(dir, outlookSessionMarker, extension, errOutlookSessionRecovery)
}

func rememberCredentialSessionExtension(dir, marker, extension string, recoveryErr error) error {
	if previous, err := readCredentialSessionExtension(dir, marker, filepath.Base(extension), recoveryErr); err == nil && previous == extension {
		return nil
	}
	f, err := os.CreateTemp(dir, marker+"-*")
	if err != nil {
		return recoveryErr
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(extension); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil || closeErr != nil || os.Rename(f.Name(), filepath.Join(dir, marker)) != nil {
		return recoveryErr
	}
	return nil
}

func credentialRuntimeRecoveryError(dir string) error {
	if _, err := os.Lstat(filepath.Join(dir, gptSessionMarker)); !errors.Is(err, os.ErrNotExist) {
		return errGPTSessionRecovery
	}
	if _, err := os.Lstat(filepath.Join(dir, outlookSessionMarker)); !errors.Is(err, os.ErrNotExist) {
		return errOutlookSessionRecovery
	}
	return nil
}

func (a *App) runtimeUserDataDirLocked(id string) string {
	if monitor := a.browserProcessMonitors[id]; monitor != nil {
		return monitor.userDataDir
	}
	return ""
}

// Ordinary profiles may share a directory. An encrypted credential or a live
// marked runtime makes that ambiguity unsafe for both the owner and the alias.
func (a *App) checkKeyPouchBrowserOwnerLocked(p *BrowserProfile, detection browserRuntimeDetection) error {
	if a.appRoot == "" {
		return nil
	}
	m := a.browserMgr
	dir := m.ResolveUserDataDir(p)
	ownRuntime := a.runtimeUserDataDirLocked(p.ProfileId)
	if p.Running && ownRuntime != "" && !sameGPTDirectory(dir, ownRuntime) {
		previous, err := gptSessionExtension(ownRuntime)
		if err != nil || previous != "" {
			return errGPTSharedRuntime
		}
		previous, err = outlookSessionExtension(ownRuntime)
		if err != nil || previous != "" {
			return errOutlookSharedRuntime
		}
	}
	for id, other := range m.Profiles {
		if id == p.ProfileId || other == nil {
			continue
		}
		activeDir := a.runtimeUserDataDirLocked(id)
		sameRuntime := other.Running && (sameGPTDirectory(dir, activeDir) ||
			detection.DebugPort > 0 && other.DebugPort == detection.DebugPort ||
			detection.PID > 0 && other.Pid == detection.PID)
		if !sameRuntime && !sameGPTDirectory(dir, m.ResolveUserDataDir(other)) {
			continue
		}
		for _, candidate := range []string{id, p.ProfileId} {
			c, err := a.readLocalGPTCredential(candidate)
			if err != nil || c != nil {
				return errGPTSharedRuntime
			}
		}
		for _, candidate := range []string{id, p.ProfileId} {
			c, err := keypouch.ReadLocalOutlookCredential(a.appRoot, candidate)
			if err != nil || c != nil {
				return errOutlookSharedRuntime
			}
		}
		if sameRuntime {
			if activeDir == "" {
				activeDir = m.ResolveUserDataDir(other)
			}
			previous, err := gptSessionExtension(activeDir)
			if err != nil || previous != "" {
				return errGPTSharedRuntime
			}
		}
		// A retained process may be undetected until this launch, with every
		// profile's in-memory Running flag still false after restarting Ant.
		if sameRuntime || detection.PID > 0 || detection.DebugPort > 0 {
			markedDir := dir
			if sameRuntime && activeDir != "" {
				markedDir = activeDir
			}
			previous, err := outlookSessionExtension(markedDir)
			if err != nil || previous != "" {
				return errOutlookSharedRuntime
			}
		}
	}
	return nil
}

func (a *App) adoptDetectedBrowserLocked(ctx context.Context, p *BrowserProfile, d browserRuntimeDetection) error {
	if err := a.checkKeyPouchBrowserOwnerLocked(p, d); err != nil {
		p.LastError = err.Error()
		return err
	}
	// Prepare the retained process before registering a launch slot, active
	// profile, window marker or URL action under the new profile ID.
	candidate := *p
	candidate.DebugPort = d.DebugPort
	warning, err := a.prepareProfileExtensionsLocked(ctx, &candidate, a.browserMgr.ProfileExtensionLoadPaths(p), true)
	if err != nil {
		if !errors.Is(err, errOutlookSessionRecovery) {
			err = errGPTSessionRecovery
		}
		p.LastError = err.Error()
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	a.markProfileLastLaunchArgsLocked(p, nil)
	a.markProfileRunningLocked(p.ProfileId, p, nil, d.PID, d.DebugPort, true, warning)
	return nil
}

func clearRecoveredGPTSession(ctx context.Context, port int, dir, extension string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := installGPTSession(ctx, port, dir, extension, nil); err != nil {
		return err
	}
	return forgetGPTSessionExtension(dir)
}

func forgetGPTSessionExtension(dir string) error {
	return forgetCredentialSessionExtension(dir, gptSessionMarker)
}

func forgetOutlookSessionExtension(dir string) error {
	return forgetCredentialSessionExtension(dir, outlookSessionMarker)
}

func forgetCredentialSessionExtension(dir, marker string) error {
	err := os.Remove(filepath.Join(dir, marker))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
