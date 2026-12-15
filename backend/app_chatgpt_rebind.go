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
)

func (a *App) chatGPTRebindExtensionDir() string {
	return a.resolveAppPath(filepath.Join("data", "extensions", browser.ChatGPTRebindExtensionID))
}

func (a *App) withChatGPTRebindHandoffLocked(ctx context.Context, p *BrowserProfile, paths []string, allowUnloaded bool, apply func(gptSessionCall, string) error) error {
	if p == nil || p.DeletedAt != "" || p.DebugPort <= 0 || !a.uniqueGPTProfileDirLocked(p) {
		return errOutlookTarget
	}
	dir := a.chatGPTRebindExtensionDir()
	if !slices.ContainsFunc(paths, func(path string) bool { return sameGPTDirectory(path, dir) }) {
		return nil
	}
	checkExtension := func(id string) (bool, error) {
		if id != browser.ChatGPTRebindExtensionID {
			return false, nil
		}
		return true, browser.VerifyChatGPTRebindFiles(dir)
	}
	profileDir := a.browserMgr.ResolveUserDataDir(p)
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	err := withBuiltinExtensionPage(ctx, p.DebugPort, profileDir, dir, "handoff.html", allowUnloaded, false, checkExtension, func(page gptSessionCall, objectID, _ string) error {
		return apply(page, objectID)
	})
	if errors.Is(err, errGPTCredentialTarget) {
		return errOutlookTarget
	}
	return err
}

// Signed opens publish the assigned address for display after the Outlook
// login handoff. The rebind extension's executable record has its own key.
func (a *App) publishChatGPTRebindOutlookEmailLocked(ctx context.Context, p *BrowserProfile, paths []string, email string, allowUnloaded bool) error {
	return a.withChatGPTRebindHandoffLocked(ctx, p, paths, allowUnloaded, func(page gptSessionCall, objectID string) error {
		const command = `async function (email) {
			const {stageChatGPTRebindOutlookEmail} = await import(chrome.runtime.getURL('stage.js'))
			return await stageChatGPTRebindOutlookEmail(email) === true
		}`
		if !callExtensionHandoff(page, objectID, command, []map[string]any{{"value": email}}) {
			return errOutlookSession
		}
		return nil
	})
}

func (a *App) clearChatGPTRebindMailboxLocked(ctx context.Context, p *BrowserProfile) error {
	// A deselected extension may still be loaded in a retained browser.
	// Target the original built-in even when future starts omit its path.
	path := a.chatGPTRebindExtensionDir()
	return a.withChatGPTRebindHandoffLocked(ctx, p, []string{path}, true, func(page gptSessionCall, objectID string) error {
		const command = `async function () {
			const {clearChatGPTRebind} = await import(chrome.runtime.getURL('stage.js'))
			return await clearChatGPTRebind() === true
		}`
		if !callExtensionHandoff(page, objectID, command, []map[string]any{}) {
			return errOutlookSession
		}
		return nil
	})
}

func (a *App) chatGPTRebindMailboxInput(p *BrowserProfile, c *keypouch.LocalOutlookCredential) (map[string]any, error) {
	input := map[string]any{
		"outlookEmail": c.Email, "emailCodeURL": c.EmailCodeURL,
		"site": c.Site, "recordId": c.RecordID, "accountName": p.ProfileName, "profileId": p.ProfileId,
	}
	gpt, err := a.readLocalGPTCredential(p.ProfileId)
	if err != nil {
		return nil, err
	}
	if gpt != nil {
		if gpt.Site != c.Site || gpt.RecordID != c.RecordID || !strings.EqualFold(gpt.Email, c.RecordEmail) || gpt.LoginSecretsPending {
			return nil, errors.New("账号凭据与 Outlook 绑定不一致或仍有待同步的密码，请核对后重试")
		}
		input["gptEmail"] = gpt.Email
		input["gptPassword"] = gpt.Password
		input["totpSecret"] = gpt.TOTPSecret
	}
	return input, nil
}

func (a *App) publishChatGPTRebindLocked(ctx context.Context, p *BrowserProfile, paths []string, c *keypouch.LocalOutlookCredential) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	input, err := a.chatGPTRebindMailboxInput(p, c)
	if err != nil {
		return err
	}
	const command = `async function (record) {
		const {stageChatGPTRebind} = await import(chrome.runtime.getURL('stage.js'))
		return await stageChatGPTRebind(record) === true
	}`
	args := []map[string]any{{"value": input}}
	err = a.withChatGPTRebindHandoffLocked(ctx, p, paths, false, func(page gptSessionCall, objectID string) error {
		if !callExtensionHandoff(page, objectID, command, args) {
			return errOutlookSession
		}
		return nil
	})
	if !errors.Is(err, errOutlookSession) {
		return err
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
