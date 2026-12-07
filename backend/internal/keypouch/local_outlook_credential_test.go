package keypouch

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalOutlookCredentialEncryptedAndBound(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	installation, gptPath := credentialTestInstallation(t)
	credential := LocalOutlookCredential{
		Site: "https://keys.example.test", RecordID: 19, RecordEmail: "member@example.test",
		Email: "mailbox@example.test", Password: "  synthetic outlook password  ",
		EmailCodeURL: "https://mail.example.test/detail?email=mailbox@example.test",
	}
	path, err := outlookCredentialPath(installation, "first")
	if err != nil || filepath.Dir(path) != filepath.Dir(gptPath) || path == gptPath {
		t.Fatal("Outlook credential does not have its own slot in the local vault")
	}
	if got, err := ReadLocalOutlookCredential(installation, "first"); err != nil || got != nil {
		t.Fatal("new instance unexpectedly has a credential")
	}
	if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
		t.Fatal("an empty read created a vault")
	}
	gpt := LocalGPTCredential{Site: credential.Site, RecordID: credential.RecordID, Email: credential.RecordEmail}
	if err := SaveLocalGPTCredential(installation, "first", gpt); err != nil {
		t.Fatal(err)
	}
	if err := SaveLocalOutlookCredential(installation, "first", credential); err != nil {
		t.Fatal(err)
	}
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{credential.Site, credential.RecordEmail, credential.Email, credential.Password, credential.EmailCodeURL} {
		if bytes.Contains(blob, []byte(value)) {
			t.Fatal("cleartext present in saved Outlook credential")
		}
	}
	if got, err := ReadLocalOutlookCredential(installation, "first"); err != nil || got == nil || *got != credential {
		t.Fatal("Outlook snapshot did not round trip")
	}
	if _, err := OpenProtectedCredential(path, localCredentialAAD+"first", blob); err == nil {
		t.Fatal("GPT authenticated the Outlook ciphertext for the same profile")
	}
	otherPath, err := outlookCredentialPath(installation, "second")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(otherPath, blob, 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := ReadLocalOutlookCredential(installation, "second"); err == nil || got != nil {
		t.Fatal("another instance accepted the copied Outlook ciphertext")
	}
	other := credential
	other.RecordID++
	if err := SaveLocalOutlookCredential(installation, "first", other); err == nil {
		t.Fatal("an existing snapshot was rebound to another record")
	}
	other = credential
	other.Site = "https://other.example.test"
	if err := SaveLocalOutlookCredential(installation, "first", other); err == nil {
		t.Fatal("an existing snapshot was rebound to another site")
	}
	credential.RecordEmail = "renamed@example.test"
	credential.Email = "new-mailbox@example.test"
	credential.Password = "  synthetic refreshed password  "
	credential.EmailCodeURL = "http://mail.example.test/inbox"
	if err := SaveLocalOutlookCredential(installation, "first", credential); err != nil {
		t.Fatal(err)
	}
	if got, err := ReadLocalOutlookCredential(installation, "first"); err != nil || got == nil || *got != credential {
		t.Fatal("same-record refresh did not update the full snapshot")
	}
	for i := 0; i < 2; i++ {
		if err := RemoveLocalOutlookCredential(installation, "first"); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := ReadLocalOutlookCredential(installation, "first"); err != nil || got != nil {
		t.Fatal("deleted Outlook snapshot remains available")
	}
	if got, err := ReadLocalGPTCredential(installation, "first"); err != nil || got == nil || *got != gpt {
		t.Fatal("the Outlook lifecycle modified the GPT snapshot")
	}
}

func TestLocalOutlookCredentialValidation(t *testing.T) {
	valid := LocalOutlookCredential{
		Site: "https://keys.example.test", RecordID: 7, RecordEmail: "member@example.test",
		Email: "mailbox@example.test", Password: "  synthetic password  ",
	}
	if err := valid.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*LocalOutlookCredential){
		"site":         func(c *LocalOutlookCredential) { c.Site += "/" },
		"record":       func(c *LocalOutlookCredential) { c.RecordID = 0 },
		"record email": func(c *LocalOutlookCredential) { c.RecordEmail = "Name <member@example.test>" },
		"mailbox":      func(c *LocalOutlookCredential) { c.Email = "mailbox@example.test\n" },
		"password":     func(c *LocalOutlookCredential) { c.Password = " \t\r\n " },
		"email code":   func(c *LocalOutlookCredential) { c.EmailCodeURL = "javascript:alert(1)" },
	} {
		t.Run(name, func(t *testing.T) {
			candidate := valid
			change(&candidate)
			if err := candidate.Validate(); err == nil {
				t.Fatal("invalid Outlook snapshot was accepted")
			}
		})
	}
}
