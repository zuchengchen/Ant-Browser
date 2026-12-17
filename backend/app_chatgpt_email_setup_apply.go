package backend

import (
	"context"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/mail"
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
	CheckOnly  bool   `json:"-"`
	RecordUID  string `json:"-"`
	Version    int64  `json:"-"`
	Email      string `json:"email"`
	Site       string `json:"site"`
	RecordID   int64  `json:"recordId"`
	Password   string `json:"password"`
	TOTPSecret string `json:"totpSecret"`
}

type chatGPTEmailSetupApplyResult struct {
	Updated         bool   `json:"updated,omitempty"`
	Skipped         string `json:"skipped,omitempty"`
	Error           string `json:"error,omitempty"`
	Pending         bool   `json:"pending,omitempty"`
	LocalSaved      bool   `json:"localSaved,omitempty"`
	LocalReady      bool
	LocalCommitted  bool
	BindingRequired bool
	RecordUID       string
	Version         int64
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
	if !applied.CheckOnly && password == "" && totp == "" {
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
		CheckOnly: req.CheckOnly, RecordUID: req.RecordUID, Version: req.Version, Email: req.Email, Site: req.Site, RecordID: req.RecordID, Password: req.Password, TOTPSecret: req.TOTPSecret,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	result, err := a.handleChatGPTEmailSetupApplied(ctx, applied)
	return launchcode.ChatGPTEmailSetupApplyReply{
		Updated: result.Updated, Skipped: result.Skipped, Error: result.Error, Pending: result.Pending, LocalSaved: result.LocalSaved,
		LocalReady: result.LocalReady, LocalCommitted: result.LocalCommitted, BindingRequired: result.BindingRequired, RecordUID: result.RecordUID, Version: result.Version,
	}, err
}

func (a *App) handleChatGPTEmailSetupApplied(ctx context.Context, applied chatGPTEmailSetupApplied) (chatGPTEmailSetupApplyResult, error) {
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
	if match == nil || next.Site != a.keyPouchSite() {
		result.BindingRequired = true
		return result, errors.New("请从 Ant 账号列表打开对应实例后重试")
	}
	client := a.keyDesktop()
	var receipt *keydesk.LoginReceipt
	var err error
	if applied.CheckOnly {
		receipt, err = client.CheckBoundLogin(ctx, match.ProfileId, next, applied.Password, applied.TOTPSecret)
	} else {
		receipt, err = client.SaveBoundLoginAt(ctx, match.ProfileId, next, applied.Password, applied.TOTPSecret, applied.RecordUID, applied.Version)
	}
	if err != nil {
		return result, errors.New("本机账号记录或凭据已变化，请核对绑定和同步中心")
	}
	if receipt == nil {
		result.BindingRequired = true
		return result, errors.New("请从 Ant 账号列表打开对应实例后重试")
	}
	result.Pending, result.RecordUID, result.Version = receipt.Pending, receipt.UID, receipt.Version
	if applied.CheckOnly {
		if applied.RecordUID != "" && applied.RecordUID != receipt.UID {
			return result, errors.New("本机账号绑定已变化，请重新打开实例后重试")
		}
		result.LocalReady = true
		return result, nil
	}
	result.LocalSaved = true
	next.Password, next.TOTPSecret = receipt.LocalCredentials()
	next.LoginSecretsPending = false
	if err := a.saveLocalGPTCredential(match.ProfileId, next); err != nil {
		result.Error = "本机记录已保存，实例缓存更新失败"
		return result, nil
	}
	if match.Running && match.DebugPort > 0 {
		paths := m.ProfileExtensionLoadPaths(match)
		if err := a.publishGPTCredentialLocked(ctx, match, paths, &next); err != nil {
			result.Error = "本机记录已保存，运行中的实例凭据刷新失败"
			return result, nil
		}
	}
	result.LocalCommitted = true
	return result, nil
}
