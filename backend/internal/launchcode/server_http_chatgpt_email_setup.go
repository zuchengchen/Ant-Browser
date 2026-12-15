package launchcode

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

func (s *LaunchServer) handleChatGPTEmailSetupApplied(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
		return
	}
	applier, ok := s.starter.(ChatGPTEmailSetupApplier)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]interface{}{"ok": false, "error": "email setup apply is unavailable"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 8192))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid body"})
		return
	}
	var in struct {
		Email      string `json:"email"`
		Site       string `json:"site"`
		RecordID   int64  `json:"recordId"`
		Password   string `json:"password"`
		TOTPSecret string `json:"totpSecret"`
	}
	if err := json.Unmarshal(body, &in); err != nil || strings.TrimSpace(in.Email) == "" ||
		strings.TrimSpace(in.Password) == "" && strings.TrimSpace(in.TOTPSecret) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid email setup payload"})
		return
	}
	reply, err := applier.ApplyChatGPTEmailSetupFromLaunch(ChatGPTEmailSetupApplyRequest{
		Email: in.Email, Site: strings.TrimSpace(in.Site), RecordID: in.RecordID, Password: in.Password, TOTPSecret: in.TOTPSecret,
	})
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]interface{}{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok": true, "updated": reply.Updated, "skipped": reply.Skipped, "error": reply.Error, "pending": reply.Pending, "localSaved": reply.LocalSaved,
	})
}
