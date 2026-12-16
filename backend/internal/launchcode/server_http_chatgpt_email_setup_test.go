package launchcode

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ant-chrome/backend/internal/browser"
)

type fakeEmailSetupStarter struct{}

func (fakeEmailSetupStarter) StartInstance(string) (*browser.Profile, error) { return nil, nil }

func (fakeEmailSetupStarter) ApplyChatGPTEmailSetupFromLaunch(req ChatGPTEmailSetupApplyRequest) (ChatGPTEmailSetupApplyReply, error) {
	return ChatGPTEmailSetupApplyReply{Updated: true}, nil
}

func (fakeEmailSetupStarter) LookupChatGPTEmailSetupFromLaunch(req ChatGPTEmailSetupRecordRequest) (ChatGPTEmailSetupRecordReply, error) {
	if req.Email != "" && req.Email != "user@example.test" {
		return ChatGPTEmailSetupRecordReply{}, errors.New("本机未找到此实例的原始信息")
	}
	return ChatGPTEmailSetupRecordReply{
		Email: "user@example.test", RawInfo: "user@example.test|pass|token|client",
		Site: "https://key.example.test", RecordID: 41,
	}, nil
}

func TestHandleChatGPTEmailSetupAppliedRejectsInvalidPayloads(t *testing.T) {
	handler := NewTestHandler(NewLaunchServer(nil, fakeEmailSetupStarter{}, nil, 0))
	const valid = `{"email":"owner@example.test","site":"https://vault.example.test","recordId":7,"password":"test-password"}`
	for name, payload := range map[string]string{
		"missing site":   strings.Replace(valid, "https://vault.example.test", "", 1),
		"invalid record": strings.Replace(valid, `"recordId":7`, `"recordId":0`, 1),
		"empty password": strings.Replace(valid, "test-password", "        ", 1),
		"invalid UTF-8":  strings.Replace(valid, "test-password", "test-\xffpassword", 1),
		"truncated JSON": valid + strings.Repeat(" ", 8192-len(valid)) + "{}",
	} {
		t.Run(name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/applied", strings.NewReader(payload))
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("invalid payload status = %d", rec.Code)
			}
		})
	}
}

func TestHandleChatGPTEmailSetupApplied(t *testing.T) {
	s := NewLaunchServer(nil, fakeEmailSetupStarter{}, nil, 0)
	handler := NewTestHandler(s)
	body, _ := json.Marshal(map[string]any{
		"email": "user@example.test", "site": "https://key.example.test", "recordId": 41,
		"password": "ChatGPT-pass-12", "totpSecret": "JBSWY3DPEHPK3PXP",
	})
	req := httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/applied", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", rec.Code, rec.Body.Bytes())
	}
	var got struct {
		OK      bool `json:"ok"`
		Updated bool `json:"updated"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || !got.OK || !got.Updated {
		t.Fatalf("reply = %+v err=%v", got, err)
	}

	passwordOnly, _ := json.Marshal(map[string]any{
		"email": "user@example.test", "site": "https://key.example.test", "recordId": 41,
		"password": "ChatGPT-pass-12",
	})
	req = httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/applied", bytes.NewReader(passwordOnly))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("password-only status = %d body = %s", rec.Code, rec.Body.Bytes())
	}

	empty, _ := json.Marshal(map[string]any{
		"email": "user@example.test", "site": "https://key.example.test", "recordId": 41,
	})
	req = httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/applied", bytes.NewReader(empty))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty secrets status = %d body = %s", rec.Code, rec.Body.Bytes())
	}
}

func TestHandleChatGPTEmailSetupRecord(t *testing.T) {
	handler := NewTestHandler(NewLaunchServer(nil, fakeEmailSetupStarter{}, nil, 0))
	req := httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/record", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", rec.Code, rec.Body.Bytes())
	}
	var got struct {
		OK          bool   `json:"ok"`
		Email       string `json:"email"`
		RawInfo     string `json:"rawInfo"`
		Site        string `json:"site"`
		RecordID    int64  `json:"recordId"`
		HasPassword bool   `json:"hasPassword"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || !got.OK || got.Email != "user@example.test" ||
		got.RawInfo != "user@example.test|pass|token|client" || got.Site != "https://key.example.test" || got.RecordID != 41 || got.HasPassword {
		t.Fatalf("reply = %+v err=%v", got, err)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/record", strings.NewReader(`{"email":"other@example.test"}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("missing record status = %d", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/record", nil)
	req.Header.Set("Origin", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("foreign origin status = %d", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/chatgpt-email-setup/record", nil)
	req.Header.Set("Origin", "chrome-extension://"+browser.ChatGPTEmailSetupExtensionID)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("plugin origin status = %d body = %s", rec.Code, rec.Body.Bytes())
	}
}
