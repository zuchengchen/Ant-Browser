package keydesk

import (
	"testing"
	"time"
)

func TestGPTLoginResultBoundAndQueued(t *testing.T) {
	c, f, cred := loginFixture(t)
	f.exec("UPDATE record SET username=? WHERE id=2", cred.Email)
	grant, err := c.GPTLoginGrant(c.ctx, "linked", cred)
	if err != nil || grant == nil {
		t.Fatal("missing grant", err)
	}
	token, err := grant.Begin(c.ctx, cred)
	if err != nil || token == "" {
		t.Fatal("missing attempt", err)
	}
	if _, err := c.Control("pause", "{}"); err != nil {
		t.Fatal(err)
	}
	lastUse := c.lastUse // The explicit pause above counts as activity.
	if supported, err := grant.Finish(c.ctx, cred, token, cred.Email, "success"); err != nil || supported {
		t.Fatal("offline save or capability indication", err)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND login_status='success' AND logged_in=0 AND refunded=1 AND prefix='retain')
		AND EXISTS(SELECT 1 FROM record WHERE id=2 AND login_status='unverified')
		AND (SELECT count(*) FROM desk_pending JOIN desk_login_results USING(op) WHERE kind='record' AND id='1')=1
		AND (SELECT count(*) FROM history WHERE record_id=1 AND json_extract(changes,'$[0].field')='login_status')=1`)
	if _, err = grant.Finish(c.ctx, cred, token, cred.Email, "rejected"); err == nil {
		t.Fatal("replayed receipt accepted")
	}
	f.loginResultSync = true
	token, err = grant.Begin(c.ctx, cred)
	if err != nil {
		t.Fatal(err)
	}
	if supported, err := grant.Finish(c.ctx, cred, token, cred.Email, "success"); err != nil || !supported {
		t.Fatal("already current", err)
	}
	f.check("(SELECT count(*) FROM desk_pending WHERE kind='record')=1")
	token, err = grant.Begin(c.ctx, cred)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = grant.Finish(c.ctx, cred, token, cred.Email, "rejected"); err != nil {
		t.Fatal(err)
	}
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND login_status='rejected' AND logged_in=0 AND refunded=1)
		AND (SELECT count(*) FROM desk_pending JOIN desk_login_results USING(op))=2`)
	f.exec("DELETE FROM desk_pending")
	f.check("NOT EXISTS(SELECT 1 FROM desk_login_results)")
	if !c.lastUse.Equal(lastUse) {
		t.Fatal("implicit receipt extended vault session")
	}
}

func TestGPTLoginMarksTotpInvalid(t *testing.T) {
	c, f, cred := loginFixture(t)
	c.wake = make(chan struct{}, 1)
	grant, err := c.GPTLoginGrant(c.ctx, "linked", cred)
	if err != nil || grant == nil {
		t.Fatal("missing grant", err)
	}
	for _, step := range []struct {
		verdict, status string
		invalid         bool
		wake            bool
		results         string
	}{
		{"totp_rejected", "unverified", true, false, "0"},
		{"rejected", "rejected", true, true, "1"},
		{"success", "success", true, true, "2"},
		{"totp_verified", "success", false, false, "2"},
		{"totp_rejected", "success", true, false, "2"},
		{"rejected", "rejected", true, true, "3"},
		{"totp_verified", "success", false, true, "4"},
	} {
		token, err := grant.Begin(c.ctx, cred)
		if err != nil || token == "" {
			t.Fatal("missing attempt", err)
		}
		if _, err := grant.Finish(c.ctx, cred, token, cred.Email, step.verdict); err != nil {
			t.Fatalf("%s: %v", step.verdict, err)
		}
		rec, err := c.v.st.GetRecord(c.ctx, cred.RecordID, false)
		if err != nil || rec.TotpInvalid != step.invalid || rec.LoginStatus != step.status {
			t.Fatalf("%s: invalid=%v status=%q error=%v; want invalid=%v status=%q", step.verdict, rec.TotpInvalid, rec.LoginStatus, err, step.invalid, step.status)
		}
		f.check("(SELECT count(*) FROM desk_pending JOIN desk_login_results USING(op))=" + step.results)
		select {
		case <-c.wake:
			if !step.wake {
				t.Fatalf("%s: woke sync without a new queued result", step.verdict)
			}
		default:
			if step.wake {
				t.Fatalf("%s: did not wake sync for a queued result", step.verdict)
			}
		}
	}
}

func TestGPTLoginVerifiedTotpRollsBackIfStatusWriteFails(t *testing.T) {
	c, f, cred := loginFixture(t)
	if err := c.v.st.SetTotpInvalid(c.ctx, cred.RecordID, true); err != nil {
		t.Fatal(err)
	}
	f.exec("CREATE TRIGGER reject_result BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'fixture'); END")
	grant, err := c.GPTLoginGrant(c.ctx, "linked", cred)
	if err != nil || grant == nil {
		t.Fatal("missing grant", err)
	}
	token, err := grant.Begin(c.ctx, cred)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := grant.Finish(c.ctx, cred, token, cred.Email, "totp_verified"); err == nil {
		t.Fatal("accepted a result without saving status")
	}
	f.check("EXISTS(SELECT 1 FROM ant_totp_invalid WHERE record_id=1) AND NOT EXISTS(SELECT 1 FROM desk_login_results)")
}

func TestGPTLoginResultRejectsStaleAttempt(t *testing.T) {
	for _, tc := range []struct{ name, setup string }{
		{"renamed", "UPDATE record SET username='changed@example.invalid' WHERE id=1"},
		{"changed password", "UPDATE record SET password='new' WHERE id=1"},
		{"changed seed", "UPDATE record SET totp_secret='' WHERE id=1"},
		{"manual login status", "UPDATE record SET login_status='rejected' WHERE id=1"},
		{"status restored", "UPDATE record SET login_status='rejected' WHERE id=1; UPDATE record SET login_status='unverified' WHERE id=1"},
		{"version restored", "UPDATE record SET version=version+1 WHERE id=1; UPDATE record SET version=version-1 WHERE id=1"},
		{"changed version", "UPDATE record SET version=version+1 WHERE id=1"},
		{"relinked", "UPDATE desk_links SET profile='other'"},
		{"ambiguous", "INSERT INTO desk_links VALUES(2,'other','linked')"},
		{"UID changed", "UPDATE desk_links SET uid='other'"},
		{"deleted", "UPDATE record SET deleted_at='2026-01-01' WHERE id=1"},
		{"blocked", `INSERT INTO desk_pending(op,kind,id,uid) VALUES('pending','record','1','uid'); INSERT INTO desk_conflict(op) VALUES('pending')`},
		{"marker failure", "CREATE TRIGGER reject_result BEFORE INSERT ON desk_login_results BEGIN SELECT RAISE(ABORT,'fixture'); END"},
		{"history failure", "CREATE TRIGGER reject_result BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'fixture'); END"},
		{"stale cache", ""},
		{"wrong email", ""},
		{"expired", ""},
		{"vault reopened", ""},
		{"vault locked", ""},
		{"owner changed", ""},
		{"generation changed", ""},
		{"superseded", ""},
		{"no verdict", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, f, cred := loginFixture(t)
			grant, err := c.GPTLoginGrant(c.ctx, "linked", cred)
			if err != nil || grant == nil {
				t.Fatal("missing grant", err)
			}
			token, err := grant.Begin(c.ctx, cred)
			if err != nil || token == "" {
				t.Fatal("missing attempt", err)
			}
			email, result := cred.Email, "success"
			switch tc.name {
			case "wrong email":
				email = "other@example.invalid"
			case "expired":
				grant.expires = time.Now().Add(-time.Second)
			case "stale cache":
				cred.Password = "changed"
			case "vault reopened":
				f.gptLoginSession = newID()
			case "vault locked":
				c.v = nil
				c.status.State = "locked"
			case "owner changed":
				c.auth.UID = newID()
			case "generation changed":
				f.cursor.Generation = newID()
			case "superseded":
				if newer, err := grant.Begin(c.ctx, cred); err != nil || newer == token {
					t.Fatal("could not start newer attempt")
				}
			case "no verdict":
				result = "timeout"
			default:
				f.exec(tc.setup)
			}
			f.exec("CREATE TEMP TABLE initial AS SELECT version,login_status,(SELECT count(*) FROM desk_pending) AS queued FROM record WHERE id=1")
			if _, err := grant.Finish(c.ctx, cred, token, email, result); err == nil {
				t.Fatal("stale result accepted")
			}
			if tc.name == "vault locked" {
				if _, err := grant.Begin(c.ctx, cred); err == nil {
					t.Fatal("locked vault granted an attempt")
				}
				if _, err := c.GPTLoginGrant(c.ctx, "linked", cred); err == nil {
					t.Fatal("locked vault fell through to pairing")
				}
			}
			if tc.name == "expired" && grant.attempt != ([32]byte{}) {
				t.Fatal("expired receipt retained")
			}
			f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND login_status=(SELECT login_status FROM initial) AND version=(SELECT version FROM initial))
				AND (SELECT count(*) FROM desk_pending)=(SELECT queued FROM initial) AND NOT EXISTS(SELECT 1 FROM history WHERE record_id=1)
				AND NOT EXISTS(SELECT 1 FROM desk_login_results) AND (SELECT op FROM desktop_context)=''`)
		})
	}
}

func TestGPTLoginRejectsLegacyWebsiteActionsBeforeNetwork(t *testing.T) {
	c, _, _ := loginFixture(t)
	c.status.State = "paused"
	const opens = "/api/records/1/ant-instance-opens"
	const grants = "/api/records/1/gpt-plugin-grants"
	for _, tc := range []struct {
		method, route, body string
		status              int
	}{
		{"POST", opens, `{"device_id":"test","login_gpt":true}`, 400},
		{"POST", opens + "?legacy=true", `{"LOGIN_GPT":true}`, 400},
		{"POST", opens, `{"login_gpt":"true"}`, 400},
		{"POST", grants, `{"code":"obsolete"}`, 405},
		{"POST", opens, `{"device_id":"test","credential_sync":true}`, offline.Status},
		{"GET", grants, "", offline.Status},
		{"DELETE", grants, `{"id":"obsolete"}`, offline.Status},
	} {
		if got := c.Request(tc.method, tc.route, tc.body); got.Status != tc.status {
			t.Errorf("%s %s got %d, want %d", tc.method, tc.route, got.Status, tc.status)
		}
	}
}
