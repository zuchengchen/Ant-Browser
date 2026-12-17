package launchcode

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"ant-chrome/backend/internal/browser"
)

func (s *LaunchServer) handleChatGPTRebindApplied(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" && origin != "chrome-extension://"+browser.ChatGPTRebindExtensionID {
		writeJSON(w, http.StatusForbidden, map[string]interface{}{"ok": false, "error": "invalid rebind origin"})
		return
	}
	applier, ok := s.starter.(ChatGPTRebindApplier)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]interface{}{"ok": false, "error": "rebind apply is unavailable"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4097))
	if err != nil || len(body) > 4096 {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid body"})
		return
	}
	var in struct {
		Preflight bool   `json:"preflight"`
		RecordUID string `json:"recordUid"`
		Version   int64  `json:"version"`
		CheckOnly bool   `json:"checkOnly"`
		ProfileID string `json:"profileId"`
		From      string `json:"from"`
		To        string `json:"to"`
		Site      string `json:"site"`
		RecordID  int64  `json:"recordId"`
	}
	if err := json.Unmarshal(body, &in); err != nil || strings.TrimSpace(in.To) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid rebind payload"})
		return
	}
	reply, err := applier.ApplyChatGPTRebindFromLaunch(ChatGPTRebindApplyRequest{
		Preflight: in.Preflight, RecordUID: in.RecordUID, Version: in.Version, CheckOnly: in.CheckOnly, ProfileID: in.ProfileID, From: in.From, To: in.To, Site: strings.TrimSpace(in.Site), RecordID: in.RecordID,
	})
	if err != nil {
		if reply.BindingRequired {
			writeJSON(w, http.StatusConflict, map[string]interface{}{"ok": false, "bindingRequired": true, "error": "请从 Ant 账号列表打开对应实例后重试"})
		} else if reply.Conflict {
			writeJSON(w, http.StatusConflict, map[string]interface{}{"ok": false, "conflict": true, "error": "本机绑定或账号记录冲突，请核对后重试"})
		} else {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"ok": false, "error": "本机记录保存失败，请检查解锁和同步状态后重试"})
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok": true, "profileName": reply.ProfileName, "usernameUpdated": reply.UsernameUpdated,
		"localSaved": reply.LocalSaved, "localReady": reply.LocalReady, "localCommitted": reply.LocalCommitted, "recordUid": reply.RecordUID, "version": reply.Version, "pending": reply.Pending, "offline": reply.Offline, "conflict": reply.Conflict,
		"usernameSkipped": reply.UsernameSkipped, "usernameError": reply.UsernameError,
	})
}
