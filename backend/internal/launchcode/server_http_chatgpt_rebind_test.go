package launchcode

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"ant-chrome/backend/internal/browser"
)

type fakeRebindStarter struct{}

func (fakeRebindStarter) StartInstance(string) (*browser.Profile, error) { return nil, nil }

func (fakeRebindStarter) ApplyChatGPTRebindFromLaunch(req ChatGPTRebindApplyRequest) (ChatGPTRebindApplyReply, error) {
	return ChatGPTRebindApplyReply{ProfileName: req.To, UsernameUpdated: true}, nil
}

func TestHandleChatGPTRebindApplied(t *testing.T) {
	s := NewLaunchServer(nil, fakeRebindStarter{}, nil, 0)
	handler := NewTestHandler(s)
	body, _ := json.Marshal(map[string]any{
		"from": "old@icloud.com", "to": "new@outlook.com",
		"site": "https://key.example.test", "recordId": 41,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/chatgpt-rebind/applied", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", rec.Code, rec.Body.Bytes())
	}
	var got struct {
		OK              bool   `json:"ok"`
		ProfileName     string `json:"profileName"`
		UsernameUpdated bool   `json:"usernameUpdated"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || !got.OK || got.ProfileName != "new@outlook.com" || !got.UsernameUpdated {
		t.Fatalf("reply = %+v err=%v", got, err)
	}
}
