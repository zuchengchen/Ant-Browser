package backend

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/launchcode"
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

func (a *App) desktopRecordForProfile(profileID string) (desktopProfileRecord, bool) {
	links, err := a.desktopLinks()
	if err != nil {
		return desktopProfileRecord{}, false
	}
	var id int64
	for recordID, profile := range links {
		if profile == profileID {
			if id != 0 {
				return desktopProfileRecord{}, false
			}
			id = recordID
		}
	}
	if id == 0 {
		return desktopProfileRecord{}, false
	}
	rec, err := a.desktopProfile(id)
	if err != nil || rec.Deleted || rec.Conflict || rec.Email == "" {
		return desktopProfileRecord{}, false
	}
	return rec, true
}

func (a *App) localChatGPTEmailSetupCredential(profileID string) (*localGPTCredential, error) {
	vault, err := a.readLocalGPTCredential(profileID)
	if err != nil {
		return nil, err
	}
	if vault != nil && vault.HasMailboxRawInfo() {
		return vault, nil
	}
	rec, ok := a.desktopRecordForProfile(profileID)
	if !ok {
		return vault, nil
	}
	if vault != nil && (vault.Site != rec.Site || vault.RecordID != rec.ID) {
		return vault, nil
	}
	next := localGPTCredential{
		Site: rec.Site, RecordID: rec.ID, Email: rec.Email,
		Password: rec.Password, TOTPSecret: rec.TOTPSecret, RawInfo: rec.RawInfo,
	}
	if vault != nil {
		next = *vault
		if next.RawInfo == "" {
			next.RawInfo = rec.RawInfo
		}
	}
	if next.Validate() != nil || !next.HasMailboxRawInfo() {
		return vault, nil
	}
	if err := a.saveLocalGPTCredential(profileID, next); err != nil && vault != nil {
		return vault, nil
	}
	return &next, nil
}

func (a *App) LookupChatGPTEmailSetupFromLaunch(req launchcode.ChatGPTEmailSetupRecordRequest) (launchcode.ChatGPTEmailSetupRecordReply, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return a.lookupChatGPTEmailSetupRecord(ctx, req.Email)
}

func (a *App) lookupChatGPTEmailSetupRecord(ctx context.Context, email string) (launchcode.ChatGPTEmailSetupRecordReply, error) {
	var reply launchcode.ChatGPTEmailSetupRecordReply
	m := a.browserMgr
	if m == nil {
		return reply, errors.New("浏览器尚未就绪")
	}
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	want := strings.TrimSpace(email)
	type match struct {
		profile    *BrowserProfile
		credential localGPTCredential
	}
	var running, all []match
	for _, p := range m.Profiles {
		if p == nil || p.DeletedAt != "" {
			continue
		}
		cred, err := a.localChatGPTEmailSetupCredential(p.ProfileId)
		if err != nil || cred == nil || !cred.HasMailboxRawInfo() {
			continue
		}
		if want != "" && !strings.EqualFold(p.ProfileName, want) && !strings.EqualFold(cred.Email, want) {
			continue
		}
		item := match{profile: p, credential: *cred}
		all = append(all, item)
		if p.Running {
			running = append(running, item)
		}
	}
	selected := running
	if len(selected) == 0 {
		selected = all
	}
	if len(selected) == 0 {
		return reply, errors.New("本机未找到此实例的原始信息")
	}
	if len(selected) > 1 {
		for _, item := range selected {
			_ = a.publishChatGPTEmailSetupLocked(ctx, item.profile, m.ProfileExtensionLoadPaths(item.profile), &item.credential)
		}
		return reply, errors.New("找到多个匹配实例，请重新打开插件面板")
	}
	item := selected[0]
	_ = a.publishChatGPTEmailSetupLocked(ctx, item.profile, m.ProfileExtensionLoadPaths(item.profile), &item.credential)
	return launchcode.ChatGPTEmailSetupRecordReply{
		Email: item.credential.Email, RawInfo: item.credential.RawInfo,
		Site: item.credential.Site, RecordID: item.credential.RecordID, TOTPSecret: item.credential.TOTPSecret,
		HasPassword: strings.TrimSpace(item.credential.Password) != "",
	}, nil
}

func (a *App) publishChatGPTEmailSetupLocked(ctx context.Context, p *BrowserProfile, paths []string, credential *localGPTCredential) error {
	if credential == nil || !credential.HasMailboxRawInfo() {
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
