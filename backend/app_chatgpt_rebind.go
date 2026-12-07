package backend

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/logger"
)

func (a *App) withChatGPTRebindHandoffLocked(ctx context.Context, p *BrowserProfile, paths []string, allowUnloaded bool, apply func(gptSessionCall, string, string) error) error {
	if p == nil || p.DeletedAt != "" || p.DebugPort <= 0 || !a.uniqueGPTProfileDirLocked(p) {
		return errOutlookTarget
	}
	dir := a.resolveAppPath(filepath.Join("data", "extensions", browser.ChatGPTRebindExtensionID))
	if !slices.ContainsFunc(paths, func(path string) bool { return sameGPTDirectory(path, dir) }) {
		return nil
	}
	if err := browser.VerifyChatGPTRebindFiles(dir); err != nil {
		logger.New("KeyPouch").Warn("换绑 Outlook 扩展校验失败，未写入邮箱", logger.F("error", err.Error()))
		return nil
	}
	profileDir := a.browserMgr.ResolveUserDataDir(p)
	err := withBuiltinExtensionPage(ctx, p.DebugPort, profileDir, dir, "handoff.html", allowUnloaded, false, func(page gptSessionCall, objectID, root string) error {
		if root != "chrome-extension://"+browser.ChatGPTRebindExtensionID+"/" {
			return errOutlookTarget
		}
		return apply(page, objectID, dir)
	})
	if errors.Is(err, errGPTCredentialTarget) {
		return errOutlookTarget
	}
	return err
}

func (a *App) publishChatGPTRebindLocked(ctx context.Context, p *BrowserProfile, paths []string, c *keypouch.LocalOutlookCredential) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	return a.withChatGPTRebindHandoffLocked(ctx, p, paths, c == nil, func(page gptSessionCall, objectID, dir string) error {
		if c == nil {
			if !callExtensionHandoff(page, objectID, `async function () {
				const {clearChatGPTRebind} = await import(chrome.runtime.getURL('stage.js'))
				return await clearChatGPTRebind() === true
			}`, []map[string]any{}) {
				return errOutlookSession
			}
			return nil
		}
		gpt, err := a.readLocalGPTCredential(p.ProfileId)
		if err != nil {
			return err
		}
		input := map[string]any{
			"outlookEmail": c.Email, "emailCodeURL": c.EmailCodeURL,
			"site": c.Site, "recordId": c.RecordID, "accountName": p.ProfileName,
		}
		if gpt != nil {
			input["gptEmail"] = gpt.Email
			input["gptPassword"] = gpt.Password
			input["totpSecret"] = gpt.TOTPSecret
			if input["site"] == "" && gpt.Site != "" {
				input["site"] = gpt.Site
				input["recordId"] = gpt.RecordID
			}
		}
		const stage = `async function (record) {
			const {stageChatGPTRebind} = await import(chrome.runtime.getURL('stage.js'))
			return await stageChatGPTRebind(record) === true
		}`
		if !callExtensionHandoff(page, objectID, stage, []map[string]any{{"value": input}}) {
			return errOutlookSession
		}
		return nil
	})
}
