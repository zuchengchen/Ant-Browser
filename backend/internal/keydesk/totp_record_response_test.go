package keydesk

import (
	"encoding/json"
	"net/http"
	"testing"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
)

func TestRecordSaveReturnsLocalTotpStatus(t *testing.T) {
	for _, tc := range []struct {
		name    string
		prefix  string
		newSeed string
		invalid bool
	}{
		{name: "unchanged record", invalid: true},
		{name: "edit other fields", prefix: "after edit", invalid: true},
		{name: "replace seed", newSeed: "MZXW6YTBOI", invalid: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, cred := loginFixture(t)
			f.api = api.New(f.st, f.user, c.change)
			if err := f.st.SetTotpInvalid(c.ctx, cred.RecordID, true); err != nil {
				t.Fatal(err)
			}
			const route = "/api/records/1"
			read := func(response Reply) store.Record {
				t.Helper()
				if response.Status != http.StatusOK {
					t.Fatalf("record API status = %d", response.Status)
				}
				var record store.Record
				if err := json.Unmarshal([]byte(response.Body), &record); err != nil {
					t.Fatal(err)
				}
				return record
			}
			current := read(c.Request("GET", route, ""))
			if !current.TotpInvalid {
				t.Fatal("fixture record was not marked")
			}
			seed := cred.TOTPSecret
			if tc.newSeed != "" {
				seed = tc.newSeed
			}
			input := struct {
				store.RecordInput
				Version int64 `json:"version"`
			}{
				RecordInput: store.RecordInput{
					GroupID:    current.GroupID,
					Username:   cred.Email,
					Password:   cred.Password,
					TOTPSecret: seed,
					Fields:     current.Fields,
				},
				Version: current.Version,
			}
			if tc.prefix != "" {
				input.Prefix = &tc.prefix
			}
			saved := read(c.Request("PUT", route, encode(input)))
			if saved.TotpInvalid != tc.invalid {
				t.Fatalf("save response totp_invalid = %v, want %v", saved.TotpInvalid, tc.invalid)
			}
			if tc.prefix != "" && saved.Prefix != tc.prefix {
				t.Fatalf("save response prefix = %q, want %q", saved.Prefix, tc.prefix)
			}
			if got := read(c.Request("GET", route, "")).TotpInvalid; got != tc.invalid {
				t.Fatalf("read-back totp_invalid = %v, want %v", got, tc.invalid)
			}
		})
	}
}
