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
	Updated bool   `json:"updated,omitempty"`
	Skipped string `json:"skipped,omitempty"`
	Error   string `json:"error,omitempty"`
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
	if applied.Password == "" || !utf8.ValidString(applied.Password) || utf8.RuneCountInString(applied.Password) < 8 {
		return errors.New("邮箱登录结果的密码无效")
	}
	if strings.TrimSpace(applied.TOTPSecret) == "" {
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
	return launchcode.ChatGPTEmailSetupApplyReply{Updated: result.Updated, Skipped: result.Skipped, Error: result.Error}, nil
}

func (a *App) handleChatGPTEmailSetupApplied(ctx context.Context, applied chatGPTEmailSetupApplied) (chatGPTEmailSetupApplyResult, error) {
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
	next := localGPTCredential{
		Site: applied.Site, RecordID: applied.RecordID, Email: applied.Email,
		Password: applied.Password, TOTPSecret: applied.TOTPSecret, RawInfo: "",
	}
	if old, err := a.readLocalGPTCredential(match.ProfileId); err == nil && old != nil {
		next.RawInfo = old.RawInfo
		next.LoginBinding = old.LoginBinding
		if old.Email != applied.Email && strings.EqualFold(old.Email, applied.Email) {
			next.Email = old.Email
		}
	}
	if err := a.saveLocalGPTCredential(match.ProfileId, next); err != nil {
		return result, err
	}
	paths := m.ProfileExtensionLoadPaths(match)
	if err := a.publishGPTCredentialLocked(ctx, match, paths, &next); err != nil {
		logger.New("KeyPouch").Warn("邮箱登录后未能刷新登录 GPT 凭据", logger.F("error", err.Error()))
	}
	skipped, syncErr := a.syncKeyPouchLoginSecrets(ctx, applied.Site, applied.RecordID, match.ProfileId, applied.Email, applied.Password, applied.TOTPSecret)
	if syncErr != nil {
		result.Error = syncErr.Error()
		return result, nil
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
		return "", errors.New("KeyPouch 尚未写入新的密码和 2FA")
	}
	return "", nil
}
