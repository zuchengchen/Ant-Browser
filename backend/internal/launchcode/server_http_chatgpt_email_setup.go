package launchcode

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"ant-chrome/backend/internal/browser"
)

func chatGPTEmailSetupOriginAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	return origin == "" || origin == "chrome-extension://"+browser.ChatGPTEmailSetupExtensionID
}

func (s *LaunchServer) handleChatGPTEmailSetupApplied(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
		return
	}
	if !chatGPTEmailSetupOriginAllowed(r) {
		writeJSON(w, http.StatusForbidden, map[string]interface{}{"ok": false, "error": "invalid email setup origin"})
		return
	}
	applier, ok := s.starter.(ChatGPTEmailSetupApplier)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]interface{}{"ok": false, "error": "email setup apply is unavailable"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8192))
	if err != nil || !utf8.Valid(body) {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid body"})
		return
	}
	var in struct {
		CheckOnly  bool   `json:"checkOnly"`
		RecordUID  string `json:"recordUid"`
		Version    int64  `json:"version"`
		Email      string `json:"email"`
		Site       string `json:"site"`
		RecordID   int64  `json:"recordId"`
		Password   string `json:"password"`
		TOTPSecret string `json:"totpSecret"`
	}
	if err := json.Unmarshal(body, &in); err != nil || strings.TrimSpace(in.Email) == "" ||
		strings.TrimSpace(in.Site) == "" || in.RecordID <= 0 ||
		!in.CheckOnly && strings.TrimSpace(in.Password) == "" && strings.TrimSpace(in.TOTPSecret) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid email setup payload"})
		return
	}
	reply, err := applier.ApplyChatGPTEmailSetupFromLaunch(ChatGPTEmailSetupApplyRequest{
		CheckOnly: in.CheckOnly, RecordUID: in.RecordUID, Version: in.Version, Email: in.Email, Site: strings.TrimSpace(in.Site), RecordID: in.RecordID, Password: in.Password, TOTPSecret: in.TOTPSecret,
	})
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]interface{}{"ok": false, "error": err.Error(), "bindingRequired": reply.BindingRequired})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok": true, "localReady": reply.LocalReady, "localCommitted": reply.LocalCommitted, "recordUid": reply.RecordUID, "version": reply.Version, "updated": reply.Updated, "skipped": reply.Skipped, "error": reply.Error, "pending": reply.Pending, "localSaved": reply.LocalSaved,
	})
}

func (s *LaunchServer) handleChatGPTEmailSetupRecord(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
		return
	}
	if !chatGPTEmailSetupOriginAllowed(r) {
		writeJSON(w, http.StatusForbidden, map[string]interface{}{"ok": false, "error": "invalid email setup origin"})
		return
	}
	applier, ok := s.starter.(ChatGPTEmailSetupApplier)
	if !ok {
		writeJSON(w, http.StatusNotImplemented, map[string]interface{}{"ok": false, "error": "email setup lookup is unavailable"})
		return
	}
	var email string
	if r.Method == http.MethodGet {
		email = strings.TrimSpace(r.URL.Query().Get("email"))
	} else if r.Body != nil {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
		if err != nil || !utf8.Valid(body) {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid body"})
			return
		}
		if len(strings.TrimSpace(string(body))) > 0 {
			var in struct {
				Email string `json:"email"`
			}
			if err := json.Unmarshal(body, &in); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid email setup payload"})
				return
			}
			email = strings.TrimSpace(in.Email)
		}
	}
	reply, err := applier.LookupChatGPTEmailSetupFromLaunch(ChatGPTEmailSetupRecordRequest{Email: email})
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]interface{}{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"ok": true, "email": reply.Email, "rawInfo": reply.RawInfo, "site": reply.Site, "recordId": reply.RecordID,
		"totpSecret": reply.TOTPSecret, "hasPassword": reply.HasPassword,
	})
}
