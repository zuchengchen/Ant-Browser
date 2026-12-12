package backend

import (
	"context"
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

func TestChatGPTEmailSetupSavesLocalBeforeKeyPouch(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	const email, site = "user@example.test", "https://keys.example.test"
	seed := localGPTCredential{Site: site, RecordID: 41, Email: email, RawInfo: email + "|mail|token|client"}
	if err := app.saveLocalGPTCredential("target", seed); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	passwordResult, err := app.handleChatGPTEmailSetupApplied(ctx, chatGPTEmailSetupApplied{
		Email: email, Site: site, RecordID: 41, Password: "ChatGPT-pass-12",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !passwordResult.Pending || passwordResult.Error == "" {
		t.Fatalf("password apply = %+v", passwordResult)
	}
	stored, err := app.readLocalGPTCredential("target")
	if err != nil || stored == nil || stored.Password != "ChatGPT-pass-12" || stored.TOTPSecret != "" ||
		!stored.LoginSecretsPending || stored.RawInfo != seed.RawInfo {
		t.Fatalf("password local = %+v err=%v", stored, err)
	}
	totpResult, err := app.handleChatGPTEmailSetupApplied(ctx, chatGPTEmailSetupApplied{
		Email: email, Site: site, RecordID: 41, TOTPSecret: "JBSWY3DPEHPK3PXP",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !totpResult.Pending {
		t.Fatalf("totp apply = %+v", totpResult)
	}
	stored, err = app.readLocalGPTCredential("target")
	if err != nil || stored == nil || stored.Password != "ChatGPT-pass-12" || stored.TOTPSecret != "JBSWY3DPEHPK3PXP" || !stored.LoginSecretsPending {
		t.Fatalf("merged local = %+v err=%v", stored, err)
	}
	app.flushPendingKeyPouchLoginSecrets(ctx)
	still, err := app.readLocalGPTCredential("target")
	if err != nil || still == nil || !still.LoginSecretsPending {
		t.Fatalf("pending after failed flush = %+v err=%v", still, err)
	}
}
