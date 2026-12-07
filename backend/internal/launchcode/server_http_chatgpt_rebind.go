package launchcode

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

func (s *LaunchServer) handleChatGPTRebindApplied(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
		return
	}
	applier, ok := s.starter.(ChatGPTRebindApplier)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]interface{}{"ok": false, "error": "rebind apply is unavailable"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4096))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid body"})
		return
	}
	var in struct {
		From     string `json:"from"`
		To       string `json:"to"`
		Site     string `json:"site"`
		RecordID int64  `json:"recordId"`
	}
	if err := json.Unmarshal(body, &in); err != nil || strings.TrimSpace(in.To) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid rebind payload"})
		return
	}
	reply, err := applier.ApplyChatGPTRebindFromLaunch(ChatGPTRebindApplyRequest{
		From: in.From, To: in.To, Site: strings.TrimSpace(in.Site), RecordID: in.RecordID,
	})
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]interface{}{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok": true, "profileName": reply.ProfileName, "usernameUpdated": reply.UsernameUpdated,
		"usernameSkipped": reply.UsernameSkipped, "usernameError": reply.UsernameError,
	})
}
