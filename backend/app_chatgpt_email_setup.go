package backend

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"ant-chrome/backend/internal/browser"
)

func (a *App) chatGPTEmailSetupExtensionDir() string {
	return a.resolveAppPath(filepath.Join("data", "extensions", browser.ChatGPTEmailSetupExtensionID))
}

func (a *App) withChatGPTEmailSetupHandoffLocked(ctx context.Context, p *BrowserProfile, paths []string, allowUnloaded bool, apply func(gptSessionCall, string) error) error {
	if p == nil || p.DeletedAt != "" || p.DebugPort <= 0 || !a.uniqueGPTProfileDirLocked(p) {
		return errGPTCredentialTarget
	}
	dir := a.chatGPTEmailSetupExtensionDir()
	if !slices.ContainsFunc(paths, func(path string) bool { return sameGPTDirectory(path, dir) }) {
		return nil
	}
	checkExtension := func(id string) (bool, error) {
		if !chromiumExtensionID.MatchString(id) {
			return false, nil
		}
		if err := browser.VerifyChatGPTEmailSetupFiles(dir); err != nil {
			return false, err
		}
		return true, nil
	}
	profileDir := a.browserMgr.ResolveUserDataDir(p)
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	return withBuiltinExtensionPage(ctx, p.DebugPort, profileDir, dir, "handoff.html", allowUnloaded, false, checkExtension, func(page gptSessionCall, objectID, _ string) error {
		return apply(page, objectID)
	})
}

func (a *App) publishChatGPTEmailSetupLocked(ctx context.Context, p *BrowserProfile, paths []string, credential *localGPTCredential) error {
	if credential == nil || !strings.Contains(credential.RawInfo, "|") {
		return a.clearChatGPTEmailSetupLocked(ctx, p, paths)
	}
	input := map[string]any{
		"email": credential.Email, "rawInfo": credential.RawInfo,
		"site": credential.Site, "recordId": credential.RecordID,
	}
	const command = `async function (record) {
		const {stageChatGPTEmailSetup} = await import(chrome.runtime.getURL('stage.js'))
		return await stageChatGPTEmailSetup(record) === true
	}`
	return a.withChatGPTEmailSetupHandoffLocked(ctx, p, paths, false, func(page gptSessionCall, objectID string) error {
		if !callExtensionHandoff(page, objectID, command, []map[string]any{{"value": input}}) {
			return errGPTSessionWrite
		}
		return nil
	})
}

func (a *App) clearChatGPTEmailSetupLocked(ctx context.Context, p *BrowserProfile, paths []string) error {
	const command = `async function () {
		const {clearChatGPTEmailSetup} = await import(chrome.runtime.getURL('stage.js'))
		return await clearChatGPTEmailSetup() === true
	}`
	return a.withChatGPTEmailSetupHandoffLocked(ctx, p, paths, true, func(page gptSessionCall, objectID string) error {
		if !callExtensionHandoff(page, objectID, command, []map[string]any{}) {
			return errGPTSessionWrite
		}
		return nil
	})
}
