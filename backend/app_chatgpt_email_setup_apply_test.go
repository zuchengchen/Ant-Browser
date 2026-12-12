package backend

import (
	"strings"
	"testing"
)

func TestChatGPTEmailSetupLinkRoundTrip(t *testing.T) {
	applied := chatGPTEmailSetupApplied{
		Email: "user@example.test", Site: "https://key.example.test", RecordID: 41,
		Password: "ChatGPT-pass-12", TOTPSecret: "JBSWY3DPEHPK3PXP",
	}
	link, err := EncodeChatGPTEmailSetupLink(applied)
	if err != nil {
		t.Fatal(err)
	}
	got, ok := ParseChatGPTEmailSetupLink(link)
	if !ok || got != applied {
		t.Fatalf("round trip = %+v", got)
	}
	if _, ok := ParseChatGPTEmailSetupLink("ant-browser://keypouch/create-open/" + strings.Repeat("ab-_", 8)); ok {
		t.Fatal("accepted a KeyPouch ticket as an email setup link")
	}
	if _, ok := ParseChatGPTEmailSetupLink(link + "?site=other"); ok {
		t.Fatal("accepted a query string")
	}
	if _, ok := ParseChatGPTEmailSetupLink("ant-browser://chatgpt-email-setup/applied/"); ok {
		t.Fatal("accepted an empty payload")
	}
}
