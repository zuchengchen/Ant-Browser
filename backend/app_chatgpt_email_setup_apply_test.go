package backend

import (
	"context"
	"encoding/json"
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

func TestChatGPTEmailSetupRequiresExplicitSyncConfirmation(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	const email = "Owner@example.test"
	samples := []string{
		`{"skipped":"unavailable"}`,
		`{"skipped":"unavailable","updated":true}`,
		`{"pending":true,"updated":true}`,
		`{"error":"rejected","updated":true}`,
		`{"ok":false,"updated":true}`,
		`{}`,
		`{"updated":true}`,
	}
	replies := make(chan string, len(samples))
	for _, sample := range samples {
		replies <- sample
	}
	close(replies)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Email string `json:"email"`
		}
		if r.URL.Path != "/api/ant/device/records/login-secrets" || json.NewDecoder(r.Body).Decode(&in) != nil || in.Email != email {
			t.Error("sync did not use the stored identity")
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		response, ok := <-replies
		if !ok {
			t.Error("unexpected extra sync")
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(response))
	}))
	defer server.Close()
	if _, err := app.keyPouchDevice(server.URL, true); err != nil {
		t.Fatal(err)
	}
	before := localGPTCredential{
		Site: server.URL, RecordID: 23, Email: email,
		TOTPSecret: "JBSWY3DPEHPK3PXP", RawInfo: "test snapshot",
	}
	if err := app.saveLocalGPTCredential("target", before); err != nil {
		t.Fatal(err)
	}
	applied := chatGPTEmailSetupApplied{
		Site: before.Site, RecordID: before.RecordID, Email: strings.ToLower(email), Password: "example-after",
	}
	ctx := context.Background()
	reply, err := app.handleChatGPTEmailSetupApplied(ctx, applied)
	if err != nil || reply.Updated || !reply.Pending || reply.Skipped != "unavailable" {
		t.Fatalf("skip reported incorrectly: %+v %v", reply, err)
	}
	expect := before
	expect.Password = applied.Password
	for remaining := len(samples) - 1; remaining >= 0; remaining-- {
		if remaining < len(samples)-1 {
			app.flushPendingKeyPouchLoginSecrets(ctx)
		}
		expect.LoginSecretsPending = remaining > 0
		got, err := app.readLocalGPTCredential("target")
		if err != nil || got == nil || *got != expect || len(replies) != remaining {
			t.Fatalf("unexpected local snapshot with %d replies left", remaining)
		}
	}
	app.flushPendingKeyPouchLoginSecrets(ctx)
}

func TestChatGPTEmailSetupLateRetryCannotAcknowledgeNewerWrite(t *testing.T) {
	isolateKeyPouchUser(t)
	app, _ := startPersistenceTestApp(t)
	const email = "owner@example.test"
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			// Stage a newer local value while the old write is still in flight.
			reply, err := app.handleChatGPTEmailSetupApplied(r.Context(), chatGPTEmailSetupApplied{
				Site: "http://" + r.Host, RecordID: 23, Email: email, Password: "second-example",
			})
			if err != nil || !reply.Pending || reply.Updated {
				t.Errorf("overlapping write reported incorrectly: %+v %v", reply, err)
			}
		}
		_, _ = w.Write([]byte(`{"updated":true}`))
	}))
	defer server.Close()
	if _, err := app.keyPouchDevice(server.URL, true); err != nil {
		t.Fatal(err)
	}
	first := localGPTCredential{
		Site: server.URL, RecordID: 23, Email: email,
		Password: "first-example", LoginSecretsPending: true,
	}
	if err := app.saveLocalGPTCredential("target", first); err != nil {
		t.Fatal(err)
	}
	for _, want := range []int32{1, 2} {
		app.flushPendingKeyPouchLoginSecrets(context.Background())
		got, err := app.readLocalGPTCredential("target")
		if err != nil || got == nil || got.Password != "second-example" || got.LoginSecretsPending != (want == 1) || calls.Load() != want {
			t.Fatalf("newer snapshot did not retain the expected sync state after retry %d", want)
		}
	}
}
