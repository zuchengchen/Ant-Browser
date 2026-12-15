package backend

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"ant-chrome/backend/internal/browser"
	"ant-chrome/backend/internal/keypouch"
)

func TestChatGPTRebindPublishKeepsOwnTimeout(t *testing.T) {
	parent, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	cancel()
	ctx, stop := context.WithTimeout(context.WithoutCancel(parent), 10*time.Second)
	defer stop()
	if err := ctx.Err(); err != nil {
		t.Fatalf("换绑沿用了 Outlook 已到期的超时: %v", err)
	}
}

func TestRenamedProfileNameKeepsPrefix(t *testing.T) {
	const from, to = "treads_62polish@icloud.com", "covellikuehner389@outlook.com"
	for _, tc := range []struct{ name, current, want string }{
		{"plain email", from, to},
		{"uppercase email", strings.ToUpper(from), to},
		{"prefixed email", "15 " + from, "15 " + to},
		{"already renamed", to, to},
		{"already prefixed", "ops " + to, "ops " + to},
		{"unrelated name", "working-profile", to},
	} {
		if got := renamedProfileName(tc.current, from, to); got != tc.want {
			t.Fatalf("%s: got %q want %q", tc.name, got, tc.want)
		}
	}
	if got := renamedProfileName("ops "+from, "ops "+from, to); got != "ops "+to {
		t.Fatalf("full prefixed from: got %q", got)
	}
}

func TestChatGPTRebindLinkRoundTrip(t *testing.T) {
	applied := chatGPTRebindApplied{
		From: "old@icloud.com", To: "new@outlook.com",
		Site: "https://key.example.test", RecordID: 41,
	}
	link, err := EncodeChatGPTRebindLink(applied)
	if err != nil {
		t.Fatal(err)
	}
	got, ok := ParseChatGPTRebindLink(link)
	if !ok || got != applied {
		t.Fatalf("round trip = %+v", got)
	}
	if _, ok := ParseChatGPTRebindLink("ant-browser://keypouch/create-open/" + strings.Repeat("ab-_", 8)); ok {
		t.Fatal("accepted a KeyPouch ticket as a rebind link")
	}
	if _, ok := ParseChatGPTRebindLink(link + "?site=other"); ok {
		t.Fatal("accepted a query string")
	}
	if _, ok := ParseChatGPTRebindLink("ant-browser://chatgpt-rebind/applied/"); ok {
		t.Fatal("accepted an empty payload")
	}
}

func TestApplyChatGPTRebindRenamesAccountAndCredentials(t *testing.T) {
	isolateKeyPouchUser(t)
	t.Setenv("ANT_KEYPOUCH_URL", "https://keys.example.test")
	app, _ := startPersistenceTestApp(t)
	defer app.closeKeyDesktop()
	p := app.browserMgr.Profiles["target"]
	const from, to = "treads_62polish@icloud.com", "covellikuehner389@outlook.com"
	p.ProfileName = "ops " + from
	if err := app.browserMgr.ProfileDAO.Upsert(p); err != nil {
		t.Fatal(err)
	}
	gpt := localGPTCredential{Site: "https://keys.example.test", RecordID: 78, Email: from, Password: "synthetic-gpt", TOTPSecret: "seed"}
	outlook := keypouch.LocalOutlookCredential{
		Site: gpt.Site, RecordID: gpt.RecordID, RecordEmail: from,
		Email: to, Password: "synthetic-outlook",
	}
	if err := app.saveLocalGPTCredential(p.ProfileId, gpt); err != nil {
		t.Fatal(err)
	}
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, p.ProfileId, outlook); err != nil {
		t.Fatal(err)
	}
	applied := chatGPTRebindApplied{From: from, To: to, Site: gpt.Site, RecordID: gpt.RecordID}
	t.Setenv("ANT_KEYPOUCH_URL", "https://other.example.test")
	if _, err := app.applyChatGPTRebindApplied(context.Background(), applied); err == nil || p.ProfileName != "ops "+from {
		t.Fatal("switched site was accepted")
	}
	t.Setenv("ANT_KEYPOUCH_URL", gpt.Site)
	swapped := outlook
	swapped.RecordEmail = "different@example.test"
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, p.ProfileId, swapped); err != nil {
		t.Fatal(err)
	}
	if _, err := app.chatGPTRebindMailboxInput(p, &swapped); err == nil {
		t.Fatal("mixed credential handoff")
	}
	if _, err := app.applyChatGPTRebindApplied(context.Background(), applied); err == nil || p.ProfileName != "ops "+from {
		t.Fatal("mismatched caches accepted")
	}
	if err := keypouch.SaveLocalOutlookCredential(app.appRoot, p.ProfileId, outlook); err != nil {
		t.Fatal(err)
	}
	result, err := app.applyChatGPTRebindApplied(context.Background(), applied)
	if err != nil {
		t.Fatal(err)
	}
	if result.UsernameError == "" {
		t.Fatal("unpaired site must report a KeyPouch username error")
	}
	if p.ProfileName != "ops "+to {
		t.Fatalf("profile name = %q", p.ProfileName)
	}
	storedGPT, err := app.readLocalGPTCredential(p.ProfileId)
	if err != nil || storedGPT == nil || storedGPT.Email != to || storedGPT.Password != gpt.Password || storedGPT.RecordID != gpt.RecordID {
		t.Fatal("unexpected GPT credentials", err)
	}
	storedOutlook, err := keypouch.ReadLocalOutlookCredential(app.appRoot, p.ProfileId)
	if err != nil || storedOutlook == nil || storedOutlook.RecordEmail != to || storedOutlook.Email != to || storedOutlook.Password != outlook.Password {
		t.Fatal("unexpected Outlook credentials", err)
	}
	if _, err := app.applyChatGPTRebindApplied(context.Background(), applied); err != nil {
		t.Fatal(err)
	}
	if p.ProfileName != "ops "+to {
		t.Fatal("second apply changed the already-renamed instance")
	}
}

func TestApplyChatGPTRebindRejectsNameConflict(t *testing.T) {
	isolateKeyPouchUser(t)
	t.Setenv("ANT_KEYPOUCH_URL", "https://keys.example.test")
	app, _ := startPersistenceTestApp(t)
	defer app.closeKeyDesktop()
	p := app.browserMgr.Profiles["target"]
	other := app.browserMgr.Profiles["untouched"]
	const from, to = "old@icloud.com", "new@outlook.com"
	p.ProfileName = from
	other.ProfileName = to
	if err := app.browserMgr.ProfileDAO.Upsert(p); err != nil {
		t.Fatal(err)
	}
	if err := app.browserMgr.ProfileDAO.Upsert(other); err != nil {
		t.Fatal(err)
	}
	gpt := localGPTCredential{Site: "https://keys.example.test", RecordID: 5, Email: from, Password: "x", TOTPSecret: "y"}
	if err := app.saveLocalGPTCredential(p.ProfileId, gpt); err != nil {
		t.Fatal(err)
	}
	_, err := app.applyChatGPTRebindApplied(context.Background(), chatGPTRebindApplied{
		From: from, To: to, Site: gpt.Site, RecordID: gpt.RecordID,
	})
	if !errors.Is(err, browser.ErrBoundProfileConflict) {
		t.Fatalf("conflict = %v", err)
	}
	if p.ProfileName != from {
		t.Fatalf("conflicting rename mutated the instance: %q", p.ProfileName)
	}
	stored, err := app.readLocalGPTCredential(p.ProfileId)
	if err != nil || stored == nil || stored.Email != from {
		t.Fatal("conflicting rename mutated the GPT credential")
	}
}
