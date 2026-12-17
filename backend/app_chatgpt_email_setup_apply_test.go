package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/launchcode"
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
	passwordOnly := applied
	passwordOnly.TOTPSecret = ""
	passwordLink, err := EncodeChatGPTEmailSetupLink(passwordOnly)
	if err != nil {
		t.Fatal(err)
	}
	parsedPassword, ok := ParseChatGPTEmailSetupLink(passwordLink)
	if !ok || parsedPassword != passwordOnly {
		t.Fatalf("password-only round trip = %+v", parsedPassword)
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

func TestChatGPTEmailSetupValidateAllowsStagedSecrets(t *testing.T) {
	base := chatGPTEmailSetupApplied{Email: "user@example.test", Site: "https://key.example.test", RecordID: 41}
	if err := base.validate(); err == nil {
		t.Fatal("accepted empty password and totp")
	}
	passwordOnly := base
	passwordOnly.Password = "ChatGPT-pass-12"
	if err := passwordOnly.validate(); err != nil {
		t.Fatal(err)
	}
	totpOnly := base
	totpOnly.TOTPSecret = "JBSWY3DPEHPK3PXP"
	if err := totpOnly.validate(); err != nil {
		t.Fatal(err)
	}
	short := passwordOnly
	short.Password = "short"
	if err := short.validate(); err == nil {
		t.Fatal("accepted a short password")
	}
}

func TestLookupChatGPTEmailSetupRecordUsesLocalVault(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	const email, site = "anes@example.test", "https://keys.example.test"
	raw := email + "|mail|token|client"
	app.browserMgr.Profiles["target"].ProfileName = email
	if err := app.saveLocalGPTCredential("target", localGPTCredential{
		Site: site, RecordID: 41, Email: email, RawInfo: raw,
	}); err != nil {
		t.Fatal(err)
	}
	reply, err := app.lookupChatGPTEmailSetupRecord(context.Background(), "")
	if err != nil || reply.Email != email || reply.RawInfo != raw || reply.Site != site || reply.RecordID != 41 {
		t.Fatalf("lookup = %+v err=%v", reply, err)
	}
	reply, err = app.lookupChatGPTEmailSetupRecord(context.Background(), email)
	if err != nil || reply.Email != email {
		t.Fatalf("email lookup = %+v err=%v", reply, err)
	}
	if _, err = app.lookupChatGPTEmailSetupRecord(context.Background(), "other@example.test"); err == nil {
		t.Fatal("unrelated email was accepted")
	}
}

func TestChatGPTEmailSetupLegacyPairedRequiresDesktopBinding(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	defer app.closeKeyDesktop()
	const email = "user@example.test"
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusConflict)
	}))
	defer server.Close()
	t.Setenv("ANT_KEYPOUCH_URL", server.URL)
	if _, err := app.keyPouchDevice(server.URL, true); err != nil {
		t.Fatal(err)
	}
	seed := localGPTCredential{Site: server.URL, RecordID: 41, Email: email,
		Password: "previous-fixture", LoginSecretsPending: true}
	if err := app.saveLocalGPTCredential("target", seed); err != nil {
		t.Fatal(err)
	}
	checked, err := app.handleChatGPTEmailSetupApplied(context.Background(), chatGPTEmailSetupApplied{
		Email: email, Site: server.URL, RecordID: seed.RecordID, CheckOnly: true,
	})
	if err == nil || !checked.BindingRequired || checked.LocalReady {
		t.Fatal("preflight allowed a legacy paired-only record")
	}
	result, err := app.handleChatGPTEmailSetupApplied(context.Background(), chatGPTEmailSetupApplied{
		Email: email, Site: server.URL, RecordID: seed.RecordID, Password: "newer-fixture",
	})
	if err == nil || !result.BindingRequired || result.LocalSaved || result.LocalCommitted {
		t.Fatal("legacy paired-only record did not require desktop binding")
	}
	stored, err := app.readLocalGPTCredential("target")
	if err != nil || stored == nil || *stored != seed || requests.Load() != 0 {
		t.Fatal("rejected write changed old pending content or contacted Key")
	}
}

func TestChatGPTEmailSetupRejectsMismatchedOrInvalidWrite(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	stored := localGPTCredential{
		Site: "https://vault.example.test", RecordID: 23, Email: "owner@example.test",
		Password: "before-example", TOTPSecret: "JBSWY3DPEHPK3PXP",
		RawInfo: "fixture", LoginSecretsPending: true,
	}
	if err := app.saveLocalGPTCredential("target", stored); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, email, password, secret string }{
		{"different email", "other@example.test", "example-after", ""},
		{"empty", stored.Email, "", ""},
		{"blank password", stored.Email, "        ", "JBSWY3DPEHPK3PXP"},
		{"embedded null", stored.Email, "before\x00after", ""},
		{"invalid seed", stored.Email, "example-after", "not-base32!"},
		{"blank seed", stored.Email, "example-after", "   "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reply, err := app.ApplyChatGPTEmailSetupFromLaunch(launchcode.ChatGPTEmailSetupApplyRequest{
				Email: tc.email, RecordID: stored.RecordID, Site: stored.Site, Password: tc.password, TOTPSecret: tc.secret,
			})
			if err == nil || reply.Updated || reply.Pending {
				t.Fatal("unsafe write was accepted")
			}
			got, err := app.readLocalGPTCredential("target")
			if err != nil || got == nil || *got != stored {
				t.Fatal("rejected write changed the local credential")
			}
		})
	}
	if err := app.saveLocalGPTCredential("untouched", stored); err != nil {
		t.Fatal(err)
	}
	_, err := app.handleChatGPTEmailSetupApplied(context.Background(), chatGPTEmailSetupApplied{
		Email: stored.Email, RecordID: stored.RecordID, Site: stored.Site, Password: "example-after",
	})
	if err == nil {
		t.Fatal("ambiguous profile accepted")
	}
	for _, id := range []string{"target", "untouched"} {
		if got, err := app.readLocalGPTCredential(id); err != nil || got == nil || *got != stored {
			t.Fatal("ambiguous write changed a local credential")
		}
	}
}
