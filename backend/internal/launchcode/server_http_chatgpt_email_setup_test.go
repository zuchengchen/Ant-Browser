package launchcode

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"ant-chrome/backend/internal/browser"
)

type fakeEmailSetupStarter struct{}

func (fakeEmailSetupStarter) StartInstance(string) (*browser.Profile, error) { return nil, nil }

func (fakeEmailSetupStarter) ApplyChatGPTEmailSetupFromLaunch(req ChatGPTEmailSetupApplyRequest) (ChatGPTEmailSetupApplyReply, error) {
	return ChatGPTEmailSetupApplyReply{Updated: true}, nil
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
