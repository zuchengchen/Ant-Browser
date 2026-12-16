package backend

import (
	"context"
	"encoding/base32"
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
	if err != nil || len(data) == 0 || len(data) > 8192 || !utf8.Valid(data) {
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
	if err != nil || address.Address != applied.Email || len(applied.Email) > 254 || strings.ContainsAny(applied.Email, "\r\n\t ") {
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
	if password != "" && (strings.TrimSpace(password) == "" || !utf8.ValidString(password) ||
		strings.ContainsAny(password, "\x00\r\n") || utf8.RuneCountInString(password) < 8) {
		return errors.New("邮箱登录结果的密码无效")
	}
	if applied.TOTPSecret != "" {
		encoding := base32.StdEncoding.WithPadding(base32.NoPadding)
		if strings.HasSuffix(totp, "=") {
			encoding = base32.StdEncoding
		}
		decoded, err := encoding.DecodeString(strings.ToUpper(totp))
		if err != nil || len(decoded) == 0 || strings.ContainsAny(totp, "\r\n") {
			return errors.New("邮箱登录结果的 2FA 种子无效")
		}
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
		if result.Pending {
			logger.New("KeyPouch").Warn("邮箱登录后的凭据仍待同步", logger.F("error", result.Error))
		}
	})
}

func (a *App) ApplyChatGPTEmailSetupFromLaunch(req launchcode.ChatGPTEmailSetupApplyRequest) (launchcode.ChatGPTEmailSetupApplyReply, error) {
	applied := chatGPTEmailSetupApplied{
		Email: req.Email, Site: req.Site, RecordID: req.RecordID, Password: req.Password, TOTPSecret: req.TOTPSecret,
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
	if err := applied.validate(); err != nil {
		return result, err
	}
	m := a.browserMgr
	if m == nil {
		return result, errors.New("浏览器尚未就绪")
	}
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	var match *BrowserProfile
	var next localGPTCredential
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
		if !strings.EqualFold(gpt.Email, applied.Email) {
			return result, errors.New("邮箱登录结果与本机记录的邮箱不一致，已停止写入")
		}
		match = p
		next = *gpt
	}
	if match == nil {
		return result, errors.New("未找到对应实例")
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
	// A retry may still be writing the previous snapshot. Keep this update
	// pending so a late response cannot supersede a newer confirmed write.
	if !a.keyPouchLoginSecretsFlushMu.TryLock() {
		result.Pending = true
		return result, nil
	}
	defer a.keyPouchLoginSecretsFlushMu.Unlock()
	skipped, syncErr := a.syncKeyPouchLoginSecrets(ctx, next.Site, next.RecordID, match.ProfileId, next.Email, next.Password, next.TOTPSecret)
	if skipped != "" {
		result.Skipped = skipped
		result.Pending = true
		return result, nil
	}
	if syncErr != nil {
		result.Error = syncErr.Error()
		result.Pending = true
		return result, nil
	}
	next.LoginSecretsPending = false
	if err := a.saveLocalGPTCredential(match.ProfileId, next); err != nil {
		logger.New("KeyPouch").Warn("邮箱登录后未能清除待同步标记", logger.F("error", err.Error()))
		result.Pending = true
		result.Error = "KeyPouch 已写入，但本机未能清除待同步标记"
		return result, nil
	}
	result.Updated = true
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
		OK      *bool  `json:"ok"`
		Updated bool   `json:"updated"`
		Skipped string `json:"skipped"`
		Pending bool   `json:"pending"`
		Error   string `json:"error"`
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
	if !out.Updated || out.Pending || out.Error != "" || (out.OK != nil && !*out.OK) {
		return "", errors.New("KeyPouch 尚未写入新的登录凭据")
	}
	return "", nil
}

func (a *App) schedulePendingKeyPouchLoginSecretsFlush() {
	if a == nil {
		return
	}
	_ = a.startBackgroundTask(a.flushPendingKeyPouchLoginSecrets)
}

func (a *App) flushPendingKeyPouchLoginSecrets(ctx context.Context) {
	if a == nil || a.browserMgr == nil || !a.keyPouchLoginSecretsFlushMu.TryLock() {
		return
	}
	defer a.keyPouchLoginSecretsFlushMu.Unlock()
	m := a.browserMgr
	m.Mutex.Lock()
	ids := make([]string, 0, len(m.Profiles))
	for id := range m.Profiles {
		ids = append(ids, id)
	}
	m.Mutex.Unlock()
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		// Read just before sending. Other records can change during a slow retry.
		m.Mutex.Lock()
		p := m.Profiles[id]
		if p == nil || p.DeletedAt != "" {
			m.Mutex.Unlock()
			continue
		}
		item, err := a.readLocalGPTCredential(id)
		m.Mutex.Unlock()
		if err != nil || item == nil || !item.LoginSecretsPending || item.Password == "" && strings.TrimSpace(item.TOTPSecret) == "" {
			continue
		}
		skipped, err := a.syncKeyPouchLoginSecrets(ctx, item.Site, item.RecordID, id, item.Email, item.Password, item.TOTPSecret)
		if err != nil {
			logger.New("KeyPouch").Warn("待同步的登录凭据尚未写回 KeyPouch", logger.F("error", err.Error()), logger.F("profileId", id))
			continue
		}
		if skipped != "" {
			continue
		}
		m.Mutex.Lock()
		gpt, readErr := a.readLocalGPTCredential(id)
		if readErr == nil && gpt != nil && gpt.LoginSecretsPending && gpt.Site == item.Site && gpt.RecordID == item.RecordID &&
			gpt.Email == item.Email && gpt.Password == item.Password && gpt.TOTPSecret == item.TOTPSecret {
			gpt.LoginSecretsPending = false
			if saveErr := a.saveLocalGPTCredential(id, *gpt); saveErr != nil {
				logger.New("KeyPouch").Warn("写回 KeyPouch 后未能清除待同步标记", logger.F("error", saveErr.Error()))
			}
		}
		m.Mutex.Unlock()
	}
}
