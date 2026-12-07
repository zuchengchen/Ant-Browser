package backend

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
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
		if !strings.HasPrefix(root, "chrome-extension://") {
			return errOutlookTarget
		}
		return apply(page, objectID, dir)
	})
	if errors.Is(err, errGPTCredentialTarget) {
		return errOutlookTarget
	}
	return err
}

func (a *App) chatGPTRebindMailboxInput(p *BrowserProfile, c *keypouch.LocalOutlookCredential) (map[string]any, error) {
	if c == nil {
		return nil, nil
	}
	input := map[string]any{
		"outlookEmail": c.Email, "emailCodeURL": c.EmailCodeURL,
		"site": c.Site, "recordId": c.RecordID, "accountName": p.ProfileName,
	}
	gpt, err := a.readLocalGPTCredential(p.ProfileId)
	if err != nil {
		return nil, err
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
	return input, nil
}

func chatGPTRebindStageCommand(clear bool) string {
	if clear {
		return `async function () {
			const {clearChatGPTRebind} = await import(chrome.runtime.getURL('stage.js'))
			return await clearChatGPTRebind() === true
		}`
	}
	return `async function (record) {
		const {stageChatGPTRebind} = await import(chrome.runtime.getURL('stage.js'))
		return await stageChatGPTRebind(record) === true
	}`
}

func (a *App) publishChatGPTRebindLocked(ctx context.Context, p *BrowserProfile, paths []string, c *keypouch.LocalOutlookCredential) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	input, err := a.chatGPTRebindMailboxInput(p, c)
	if err != nil {
		return err
	}
	command := chatGPTRebindStageCommand(c == nil)
	args := []map[string]any{}
	if input != nil {
		args = []map[string]any{{"value": input}}
	}
	err = a.withChatGPTRebindHandoffLocked(ctx, p, paths, c == nil, func(page gptSessionCall, objectID, dir string) error {
		if !callExtensionHandoff(page, objectID, command, args) {
			return errOutlookSession
		}
		return nil
	})
	if err == nil {
		return nil
	}
	if stageChatGPTRebindOnOpenPages(ctx, p.DebugPort, command, args) {
		return nil
	}
	return err
}

func (a *App) restageChatGPTRebindLocked(ctx context.Context, p *BrowserProfile, paths []string) error {
	if p == nil || p.DeletedAt != "" || p.DebugPort <= 0 {
		return nil
	}
	credential, err := keypouch.ReadLocalOutlookCredential(a.appRoot, p.ProfileId)
	if err != nil {
		return err
	}
	if credential == nil || credential.RecordEmail != p.ProfileName {
		return nil
	}
	var last error
	for attempt := 0; attempt < 3; attempt++ {
		last = a.publishChatGPTRebindLocked(ctx, p, paths, credential)
		if last == nil {
			return nil
		}
		timer := time.NewTimer(400 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return last
		case <-timer.C:
		}
	}
	return last
}

func stageChatGPTRebindOnOpenPages(ctx context.Context, port int, command string, args []map[string]any) bool {
	if port <= 0 {
		return false
	}
	var tabs []struct {
		URL    string `json:"url"`
		Socket string `json:"webSocketDebuggerUrl"`
	}
	if fetchBrowserDebugJSONContext(ctx, keyPouchDebugClient, port, "/json/list", &tabs) != nil {
		return false
	}
	prefix := "chrome-extension://" + browser.ChatGPTRebindExtensionID + "/"
	for _, tab := range tabs {
		if !strings.HasPrefix(tab.URL, prefix) || tab.Socket == "" {
			continue
		}
		page, closePage, err := chatGPTCDP(ctx, chatGPTPageTarget{Socket: tab.Socket})
		if err != nil {
			continue
		}
		storage, err := waitGPTSessionValue(ctx, page, `window === window.top && chrome.storage?.session || null`, false)
		objectID, _ := storage["objectId"].(string)
		ok := err == nil && objectID != "" && callExtensionHandoff(page, objectID, command, args)
		closePage()
		if ok {
			return true
		}
	}
	return false
}
