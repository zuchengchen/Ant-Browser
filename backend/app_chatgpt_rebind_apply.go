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

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
	"ant-chrome/backend/internal/launchcode"
	"ant-chrome/backend/internal/logger"
)

const chatGPTRebindAppliedPrefix = "ant-browser://chatgpt-rebind/applied/"

type chatGPTRebindApplied struct {
	From     string `json:"from,omitempty"`
	To       string `json:"to"`
	Site     string `json:"site,omitempty"`
	RecordID int64  `json:"recordId,omitempty"`
}

type chatGPTRebindApplyResult struct {
	ProfileName     string `json:"profileName,omitempty"`
	UsernameUpdated bool   `json:"usernameUpdated"`
	UsernameSkipped string `json:"usernameSkipped,omitempty"`
	UsernameError   string `json:"usernameError,omitempty"`
}

func IsChatGPTRebindLink(raw string) bool {
	_, ok := ParseChatGPTRebindLink(raw)
	return ok
}

func EncodeChatGPTRebindLink(applied chatGPTRebindApplied) (string, error) {
	if err := applied.validate(); err != nil {
		return "", err
	}
	payload, err := json.Marshal(applied)
	if err != nil {
		return "", err
	}
	return chatGPTRebindAppliedPrefix + base64.RawURLEncoding.EncodeToString(payload), nil
}

func ParseChatGPTRebindLink(raw string) (chatGPTRebindApplied, bool) {
	payload, ok := strings.CutPrefix(raw, chatGPTRebindAppliedPrefix)
	if !ok || payload == "" || strings.ContainsAny(payload, "/?#") {
		return chatGPTRebindApplied{}, false
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(payload)
	if err != nil || len(data) == 0 || len(data) > 4096 {
		return chatGPTRebindApplied{}, false
	}
	var applied chatGPTRebindApplied
	if err := json.Unmarshal(data, &applied); err != nil {
		return chatGPTRebindApplied{}, false
	}
	if err := applied.validate(); err != nil {
		return chatGPTRebindApplied{}, false
	}
	return applied, true
}

func (applied chatGPTRebindApplied) validate() error {
	if !validRebindAccountEmail(applied.To) {
		return errors.New("换绑结果缺少有效的 Outlook 邮箱")
	}
	if applied.From != "" && strings.ContainsAny(applied.From, "\r\n") {
		return errors.New("换绑结果的原账号名无效")
	}
	if applied.Site != "" {
		site, err := keypouch.NormalizeOrigin(applied.Site)
		if err != nil || site != applied.Site || applied.RecordID <= 0 {
			return errors.New("换绑结果的 KeyPouch 记录无效")
		}
	} else if applied.RecordID != 0 {
		return errors.New("换绑结果的 KeyPouch 记录无效")
	}
	if applied.From == "" && (applied.Site == "" || applied.RecordID <= 0) {
		return errors.New("换绑结果缺少实例或记录")
	}
	return nil
}

func validRebindAccountEmail(value string) bool {
	if len(value) > 254 || strings.ContainsAny(value, "\r\n\t ") {
		return false
	}
	address, err := mail.ParseAddress(value)
	return err == nil && address.Name == "" && address.Address == value
}

func HandleChatGPTRebindLink(a *App, raw string) {
	applied, ok := ParseChatGPTRebindLink(raw)
	if !ok || a == nil {
		return
	}
	_ = a.startBackgroundTask(func(ctx context.Context) {
		result, err := a.handleChatGPTRebindApplied(ctx, applied)
		if err != nil && ctx.Err() == nil {
			logger.New("KeyPouch").Warn("换绑后同步实例名失败", logger.F("error", err.Error()))
		}
		if result.UsernameError != "" {
			logger.New("KeyPouch").Warn("换绑后未更新 KeyPouch 账号名", logger.F("error", result.UsernameError))
		}
	})
}

func (a *App) ApplyChatGPTRebindFromLaunch(req launchcode.ChatGPTRebindApplyRequest) (launchcode.ChatGPTRebindApplyReply, error) {
	applied := chatGPTRebindApplied{From: req.From, To: req.To, Site: req.Site, RecordID: req.RecordID}
	if err := applied.validate(); err != nil {
		return launchcode.ChatGPTRebindApplyReply{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	result, err := a.handleChatGPTRebindApplied(ctx, applied)
	return launchcode.ChatGPTRebindApplyReply{
		ProfileName: result.ProfileName, UsernameUpdated: result.UsernameUpdated,
		UsernameSkipped: result.UsernameSkipped, UsernameError: result.UsernameError,
	}, err
}

func (a *App) handleChatGPTRebindApplied(ctx context.Context, applied chatGPTRebindApplied) (chatGPTRebindApplyResult, error) {
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	if err := ctx.Err(); err != nil || a.browserMgr == nil {
		return chatGPTRebindApplyResult{}, err
	}
	return a.applyChatGPTRebindApplied(ctx, applied)
}

func renamedProfileName(current, from, to string) string {
	current = strings.TrimSpace(current)
	from = strings.TrimSpace(from)
	to = strings.TrimSpace(to)
	if current == "" || to == "" {
		return current
	}
	if extracted := expectedChatGPTEmail(current); extracted != "" {
		if strings.EqualFold(extracted, to) {
			return current
		}
		fromEmail := expectedChatGPTEmail(from)
		if from == "" || strings.EqualFold(extracted, from) || strings.EqualFold(extracted, fromEmail) {
			idx := strings.Index(strings.ToLower(current), strings.ToLower(extracted))
			if idx >= 0 {
				return current[:idx] + to + current[idx+len(extracted):]
			}
		}
	}
	if from != "" && strings.EqualFold(current, from) {
		return to
	}
	if strings.EqualFold(current, to) {
		return current
	}
	return to
}

func (a *App) applyChatGPTRebindApplied(ctx context.Context, applied chatGPTRebindApplied) (chatGPTRebindApplyResult, error) {
	var updated *BrowserProfile
	var result chatGPTRebindApplyResult
	var profileID string
	err := func() error {
		m := a.browserMgr
		m.Mutex.Lock()
		defer m.Mutex.Unlock()
		p := a.findChatGPTRebindProfileLocked(applied)
		if p == nil {
			return errors.New("未找到对应实例")
		}
		profileID = p.ProfileId
		nextName := renamedProfileName(p.ProfileName, applied.From, applied.To)
		if nextName == "" {
			return errors.New("换绑后的实例名无效")
		}
		previousName := p.ProfileName
		oldGPT, err := a.readLocalGPTCredential(p.ProfileId)
		if err != nil {
			return err
		}
		oldOutlook, err := keypouch.ReadLocalOutlookCredential(a.appRoot, p.ProfileId)
		if err != nil {
			return err
		}
		rollback := func() {
			if p.ProfileName != previousName {
				_ = a.renameChatGPTRebindProfileLocked(p, p.ProfileName, previousName)
			}
			if oldGPT != nil {
				_ = a.saveLocalGPTCredential(p.ProfileId, *oldGPT)
			}
			if oldOutlook != nil {
				_ = keypouch.SaveLocalOutlookCredential(a.appRoot, p.ProfileId, *oldOutlook)
			}
		}
		if previousName != nextName {
			if err := a.renameChatGPTRebindProfileLocked(p, previousName, nextName); err != nil {
				return err
			}
		}
		if oldGPT != nil && !strings.EqualFold(oldGPT.Email, applied.To) {
			next := *oldGPT
			next.Email = applied.To
			if err := next.Validate(); err != nil {
				rollback()
				return err
			}
			if err := a.saveLocalGPTCredential(p.ProfileId, next); err != nil {
				rollback()
				return err
			}
		}
		if oldOutlook != nil && oldOutlook.RecordEmail != applied.To {
			next := *oldOutlook
			next.RecordEmail = applied.To
			if err := next.Validate(); err != nil {
				rollback()
				return err
			}
			if err := keypouch.SaveLocalOutlookCredential(a.appRoot, p.ProfileId, next); err != nil {
				rollback()
				return err
			}
		}
		if p.Running && p.DebugPort > 0 {
			gpt, _ := a.readLocalGPTCredential(p.ProfileId)
			outlook, _ := keypouch.ReadLocalOutlookCredential(a.appRoot, p.ProfileId)
			paths := m.ProfileExtensionLoadPaths(p)
			if gpt != nil {
				if err := a.publishGPTCredentialLocked(ctx, p, paths, gpt); err != nil {
					logger.New("KeyPouch").Warn("换绑后未刷新登录 GPT 凭据", logger.F("error", err.Error()))
				}
			}
			if outlook != nil {
				if err := a.publishOutlookCredentialLocked(ctx, p, paths, outlook); err != nil {
					logger.New("KeyPouch").Warn("换绑后未刷新 Outlook 凭据", logger.F("error", err.Error()))
				}
			}
		}
		updated = copyBrowserProfileSnapshot(p)
		result.ProfileName = p.ProfileName
		return nil
	}()
	a.emitBrowserInstanceUpdated(updated)
	if err != nil {
		return result, err
	}
	if applied.Site != "" && applied.RecordID > 0 && profileID != "" {
		skipped, syncErr := a.syncKeyPouchRebindUsername(ctx, applied.Site, applied.RecordID, profileID, applied.From, applied.To)
		if syncErr != nil {
			result.UsernameError = syncErr.Error()
			logger.New("KeyPouch").Warn("换绑后未更新 KeyPouch 账号名", logger.F("error", syncErr.Error()))
		} else if skipped != "" {
			result.UsernameSkipped = skipped
		} else {
			result.UsernameUpdated = true
		}
	}
	return result, nil
}

func (a *App) syncKeyPouchRebindUsername(ctx context.Context, site string, recordID int64, profileID, from, to string) (string, error) {
	d, err := a.keyPouchDevice(site, false)
	if errors.Is(err, os.ErrNotExist) {
		return "", errors.New("本机未配对该 KeyPouch 站点")
	}
	if err != nil {
		return "", err
	}
	var out struct {
		Username string `json:"username"`
		Updated  bool   `json:"updated"`
		Skipped  string `json:"skipped"`
	}
	err = d.Post(ctx, "/api/ant/device/records/username", map[string]any{
		"record_id": recordID, "profile_id": profileID, "username": to, "from": from,
	}, &out)
	if err != nil {
		return "", err
	}
	if out.Skipped != "" {
		return out.Skipped, nil
	}
	if !out.Updated {
		return "", errors.New("KeyPouch 账号名尚未变为 Outlook 邮箱")
	}
	return "", nil
}

func (a *App) renameChatGPTRebindProfileLocked(p *BrowserProfile, from, to string) error {
	if p == nil || from == to {
		return nil
	}
	if dao, ok := a.browserMgr.ProfileDAO.(*browser.SQLiteProfileDAO); ok {
		renamed, err := dao.CompareAndSwapProfileName(p.ProfileId, from, to)
		if err != nil {
			return err
		}
		p.ProfileName = renamed.ProfileName
		p.UpdatedAt = renamed.UpdatedAt
		return nil
	}
	for id, other := range a.browserMgr.Profiles {
		if id != p.ProfileId && other != nil && other.DeletedAt == "" && strings.EqualFold(other.ProfileName, to) {
			return browser.ErrBoundProfileConflict
		}
	}
	p.ProfileName = to
	p.UpdatedAt = time.Now().Format(time.RFC3339)
	if err := a.browserMgr.SaveProfile(p); err != nil {
		p.ProfileName = from
		return err
	}
	return nil
}

func (a *App) findChatGPTRebindProfileLocked(applied chatGPTRebindApplied) *BrowserProfile {
	var match *BrowserProfile
	for _, p := range a.browserMgr.Profiles {
		if p == nil || p.DeletedAt != "" {
			continue
		}
		if applied.Site != "" && applied.RecordID > 0 {
			gpt, err := a.readLocalGPTCredential(p.ProfileId)
			if err != nil {
				continue
			}
			outlook, err := keypouch.ReadLocalOutlookCredential(a.appRoot, p.ProfileId)
			if err != nil {
				continue
			}
			if gpt != nil && gpt.Site == applied.Site && gpt.RecordID == applied.RecordID ||
				outlook != nil && outlook.Site == applied.Site && outlook.RecordID == applied.RecordID {
				if match != nil {
					return nil
				}
				match = p
			}
			continue
		}
		if applied.From != "" && (p.ProfileName == applied.From || strings.EqualFold(expectedChatGPTEmail(p.ProfileName), applied.From)) {
			if match != nil {
				return nil
			}
			match = p
		}
	}
	return match
}
