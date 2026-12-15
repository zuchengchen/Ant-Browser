package backend

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/mail"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"ant-chrome/backend/internal/keydesk"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/launchcode"
	"ant-chrome/backend/internal/logger"
)

const chatGPTEmailSetupAppliedPrefix = "ant-browser://chatgpt-email-setup/applied/"

type chatGPTEmailSetupApplied struct {
	Email      string `json:"email"`
	Site       string `json:"site"`
	RecordID   int64  `json:"recordId"`
	Password   string `json:"password"`
	TOTPSecret string `json:"totpSecret"`
}

type chatGPTEmailSetupApplyResult struct {
	Updated    bool   `json:"updated,omitempty"`
	Skipped    string `json:"skipped,omitempty"`
	Error      string `json:"error,omitempty"`
	Pending    bool   `json:"pending,omitempty"`
	LocalSaved bool   `json:"localSaved,omitempty"`
	receipt    *keydesk.LoginReceipt
}

func IsChatGPTEmailSetupLink(raw string) bool {
	_, ok := ParseChatGPTEmailSetupLink(raw)
	return ok
}

func EncodeChatGPTEmailSetupLink(applied chatGPTEmailSetupApplied) (string, error) {
	if err := applied.validate(); err != nil {
		return "", err
	}
	payload, err := json.Marshal(applied)
	if err != nil {
		return "", err
	}
	return chatGPTEmailSetupAppliedPrefix + base64.RawURLEncoding.EncodeToString(payload), nil
}

func ParseChatGPTEmailSetupLink(raw string) (chatGPTEmailSetupApplied, bool) {
	payload, ok := strings.CutPrefix(raw, chatGPTEmailSetupAppliedPrefix)
	if !ok || payload == "" || strings.ContainsAny(payload, "/?#") {
		return chatGPTEmailSetupApplied{}, false
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(payload)
	if err != nil || len(data) == 0 || len(data) > 8192 {
		return chatGPTEmailSetupApplied{}, false
	}
	var applied chatGPTEmailSetupApplied
	if err := json.Unmarshal(data, &applied); err != nil {
		return chatGPTEmailSetupApplied{}, false
	}
	if err := applied.validate(); err != nil {
		return chatGPTEmailSetupApplied{}, false
	}
	return applied, true
}

func (applied chatGPTEmailSetupApplied) validate() error {
	address, err := mail.ParseAddress(applied.Email)
	if err != nil || address.Address != applied.Email || strings.ContainsAny(applied.Email, "\r\n\t ") {
		return errors.New("邮箱登录结果缺少有效邮箱")
	}
	site, err := keypouch.NormalizeOrigin(applied.Site)
	if err != nil || site != applied.Site || applied.RecordID <= 0 {
		return errors.New("邮箱登录结果的 KeyPouch 记录无效")
	}
	password, totp := applied.Password, strings.TrimSpace(applied.TOTPSecret)
	if password == "" && totp == "" {
		return errors.New("邮箱登录结果缺少密码或 2FA 种子")
	}
	if password != "" && (!utf8.ValidString(password) || utf8.RuneCountInString(password) < 8) {
		return errors.New("邮箱登录结果的密码无效")
	}
	if totp != "" && !utf8.ValidString(totp) {
		return errors.New("邮箱登录结果的 2FA 种子无效")
	}
	return nil
}

func HandleChatGPTEmailSetupLink(a *App, raw string) {
	applied, ok := ParseChatGPTEmailSetupLink(raw)
	if !ok || a == nil {
		return
	}
	_ = a.startBackgroundTask(func(ctx context.Context) {
		result, err := a.handleChatGPTEmailSetupApplied(ctx, applied)
		if err != nil && ctx.Err() == nil {
			logger.New("KeyPouch").Warn("邮箱登录后同步密码失败", logger.F("error", err.Error()))
		}
		if result.Error != "" {
			logger.New("KeyPouch").Warn("邮箱登录后未更新 KeyPouch 密码", logger.F("error", result.Error))
		}
	})
}

func (a *App) ApplyChatGPTEmailSetupFromLaunch(req launchcode.ChatGPTEmailSetupApplyRequest) (launchcode.ChatGPTEmailSetupApplyReply, error) {
	applied := chatGPTEmailSetupApplied{
		Email: req.Email, Site: req.Site, RecordID: req.RecordID, Password: req.Password, TOTPSecret: req.TOTPSecret,
	}
	if err := applied.validate(); err != nil {
		return launchcode.ChatGPTEmailSetupApplyReply{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	result, err := a.handleChatGPTEmailSetupApplied(ctx, applied)
	if err != nil {
		return launchcode.ChatGPTEmailSetupApplyReply{}, err
	}
	return launchcode.ChatGPTEmailSetupApplyReply{Updated: result.Updated, Skipped: result.Skipped, Error: result.Error, Pending: result.Pending, LocalSaved: result.LocalSaved}, nil
}

func (a *App) handleChatGPTEmailSetupApplied(ctx context.Context, applied chatGPTEmailSetupApplied) (chatGPTEmailSetupApplyResult, error) {
	result, err := a.saveChatGPTEmailSetup(ctx, applied)
	if err != nil || result.receipt == nil {
		return result, err
	}
	// The local transaction and the instance update are complete. Do not hold
	// the browser manager lock while the desktop sync loop contacts KeyPouch.
	wait, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	result.Updated = result.receipt.Confirmed(wait)
	result.Pending = !result.Updated
	result.receipt = nil
	return result, nil
}

func (a *App) saveChatGPTEmailSetup(ctx context.Context, applied chatGPTEmailSetupApplied) (chatGPTEmailSetupApplyResult, error) {
	var result chatGPTEmailSetupApplyResult
	m := a.browserMgr
	if m == nil {
		return result, errors.New("浏览器尚未就绪")
	}
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	var match *BrowserProfile
	for _, p := range m.Profiles {
		if p == nil || p.DeletedAt != "" {
			continue
		}
		gpt, err := a.readLocalGPTCredential(p.ProfileId)
		if err != nil || gpt == nil || gpt.Site != applied.Site || gpt.RecordID != applied.RecordID {
			continue
		}
		if match != nil {
			return result, errors.New("找到多个匹配实例")
		}
		match = p
	}
	if match == nil {
		return result, errors.New("未找到对应实例")
	}
	next := localGPTCredential{Site: applied.Site, RecordID: applied.RecordID, Email: applied.Email}
	if old, err := a.readLocalGPTCredential(match.ProfileId); err == nil && old != nil {
		next = *old
		next.Site, next.RecordID, next.Email = applied.Site, applied.RecordID, applied.Email
		if old.Email != applied.Email && strings.EqualFold(old.Email, applied.Email) {
			next.Email = old.Email
		}
	}
	if next.Site == a.keyPouchSite() {
		receipt, err := a.keyDesktop().SaveBoundLogin(ctx, match.ProfileId, next, applied.Password, applied.TOTPSecret)
		if err != nil {
			return result, errors.New("本机账号记录保存失败，请核对实例绑定、记录版本和同步状态")
		}
		result.receipt = receipt
		result.LocalSaved = receipt != nil
	}
	if applied.Password != "" {
		next.Password = applied.Password
	}
	if totp := strings.TrimSpace(applied.TOTPSecret); totp != "" {
		next.TOTPSecret = totp
	}
	// A bound record has exactly one uploader, the durable desktop queue.
	// Do not let the old paired-device retry overwrite a later manual edit.
	next.LoginSecretsPending = !result.LocalSaved
	if err := a.saveLocalGPTCredential(match.ProfileId, next); err != nil {
		if result.LocalSaved {
			return chatGPTEmailSetupApplyResult{LocalSaved: true, Pending: true, Error: "本机记录已保存，实例缓存更新失败"}, nil
		}
		return result, err
	}
	paths := m.ProfileExtensionLoadPaths(match)
	if err := a.publishGPTCredentialLocked(ctx, match, paths, &next); err != nil {
		logger.New("KeyPouch").Warn("邮箱登录后未能刷新登录 GPT 凭据", logger.F("error", err.Error()))
	}
	if result.LocalSaved {
		return result, nil
	}
	skipped, syncErr := a.syncKeyPouchLoginSecrets(ctx, next.Site, next.RecordID, match.ProfileId, next.Email, next.Password, next.TOTPSecret)
	if syncErr != nil {
		result.Error = syncErr.Error()
		result.Pending = true
		return result, nil
	}
	next.LoginSecretsPending = false
	if err := a.saveLocalGPTCredential(match.ProfileId, next); err != nil {
		logger.New("KeyPouch").Warn("邮箱登录后未能清除待同步标记", logger.F("error", err.Error()))
	}
	result.Updated = skipped == ""
	result.Skipped = skipped
	return result, nil
}

func (a *App) syncKeyPouchLoginSecrets(ctx context.Context, site string, recordID int64, profileID, email, password, totp string) (string, error) {
	d, err := a.keyPouchDevice(site, false)
	if errors.Is(err, os.ErrNotExist) {
		return "", errors.New("本机未配对该 KeyPouch 站点")
	}
	if err != nil {
		return "", err
	}
	var out struct {
		Password   string `json:"password"`
		TOTPSecret string `json:"totp_secret"`
		Updated    bool   `json:"updated"`
		Skipped    string `json:"skipped"`
	}
	err = d.Post(ctx, "/api/ant/device/records/login-secrets", map[string]any{
		"record_id": recordID, "profile_id": profileID, "email": email, "password": password, "totp_secret": totp,
	}, &out)
	if err != nil {
		return "", err
	}
	if out.Skipped != "" {
		return out.Skipped, nil
	}
	if !out.Updated {
		return "", errors.New("KeyPouch 尚未写入新的登录凭据")
	}
	return "", nil
}

func (a *App) schedulePendingKeyPouchLoginSecretsFlush() {
	if a == nil {
		return
	}
	_ = a.startBackgroundTask(func(ctx context.Context) {
		if !a.keyPouchLoginSecretsFlushMu.TryLock() {
			return
		}
		defer a.keyPouchLoginSecretsFlushMu.Unlock()
		a.flushPendingKeyPouchLoginSecrets(ctx)
	})
}

func (a *App) flushPendingKeyPouchLoginSecrets(ctx context.Context) {
	if a == nil || a.browserMgr == nil {
		return
	}
	type pending struct {
		profileID, site, email, password, totp string
		recordID                               int64
	}
	var items []pending
	a.browserMgr.Mutex.Lock()
	for _, p := range a.browserMgr.Profiles {
		if p == nil || p.DeletedAt != "" {
			continue
		}
		gpt, err := a.readLocalGPTCredential(p.ProfileId)
		if err != nil || gpt == nil || !gpt.LoginSecretsPending {
			continue
		}
		if gpt.Password == "" && strings.TrimSpace(gpt.TOTPSecret) == "" {
			continue
		}
		items = append(items, pending{
			profileID: p.ProfileId, site: gpt.Site, recordID: gpt.RecordID,
			email: gpt.Email, password: gpt.Password, totp: gpt.TOTPSecret,
		})
	}
	a.browserMgr.Mutex.Unlock()
	for _, item := range items {
		if ctx.Err() != nil {
			return
		}
		_, err := a.syncKeyPouchLoginSecrets(ctx, item.site, item.recordID, item.profileID, item.email, item.password, item.totp)
		if err != nil {
			logger.New("KeyPouch").Warn("待同步的登录凭据尚未写回 KeyPouch", logger.F("error", err.Error()), logger.F("profileId", item.profileID))
			continue
		}
		a.browserMgr.Mutex.Lock()
		gpt, readErr := a.readLocalGPTCredential(item.profileID)
		if readErr == nil && gpt != nil && gpt.LoginSecretsPending && gpt.Site == item.site && gpt.RecordID == item.recordID &&
			gpt.Password == item.password && gpt.TOTPSecret == item.totp {
			gpt.LoginSecretsPending = false
			if saveErr := a.saveLocalGPTCredential(item.profileID, *gpt); saveErr != nil {
				logger.New("KeyPouch").Warn("写回 KeyPouch 后未能清除待同步标记", logger.F("error", saveErr.Error()))
			}
		}
		a.browserMgr.Mutex.Unlock()
	}
}
