package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMofaSchedulingStatusAndReadback(t *testing.T) {
	const future = "2999-01-01T00:00:00Z"
	for _, tc := range []struct {
		name, status, until, reason string
		blocked                     bool
	}{
		{"inactive", "inactive", "", "", true},
		{"disabled", "disabled", "", "", true},
		{"disabled by error", "error", "", "", true},
		{"401 present", "active", future, "OAuth 401: expired", true},
		{"401 authentication", "active", future, "Authentication failed (401): expired", true},
		{"401 exhausted", "active", future, "token refresh retry exhausted: failed: token refresh failed: status 401, invalid", true},
		{"401 structured", "active", future, ` {"status_code":401,"detail":"ignored"}`, true},
		{"401 expired", "active", "2020-01-01T00:00:00Z", "OAuth 401: expired", false},
		{"401 history", "active", "", "OAuth 401: expired", false},
		{"rate limit", "active", future, `{"status_code":429,"nested":{"status_code":401}}`, false},
		{"401 mention", "active", future, "429: please consult log 401", false},
		{"healthy off", "active", "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			email := mofaStockFixtureEmail
			current := mofaWriteAccountFixture(tc.status, email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
			current["concurrency"] = mofaStockConcurrency
			if tc.until != "" {
				current["temp_unschedulable_until"] = tc.until
			}
			current["temp_unschedulable_reason"] = tc.reason
			read := func(account map[string]any) mofaWriteStep {
				return mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: account}
			}
			steps := []mofaWriteStep{read(current)}
			if !tc.blocked {
				saved := mofaWriteCloneAccount(current)
				saved["schedulable"] = true
				steps = append(steps, mofaWriteOpenSchedulingStep(t, saved), read(saved))
			}
			client := mofaWriteFixture(t, steps...)
			result, err := client.openStockScheduling(context.Background(), email, mofaStockResult{Action: "skipped", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID, workspaceID: mofaWriteWorkspace})
			if err != nil || result.Action != "skipped" || result.AccountID != mofaWriteAccountID || (result.Schedulable == nil) != tc.blocked || !tc.blocked && !*result.Schedulable {
				t.Fatal("incorrect result", result, err)
			}
		})
	}
}

func TestMofaBlockedSchedulingNeverExposesEnabledFlag(t *testing.T) {
	for _, state := range []string{"inactive", "disabled", "error", "active"} {
		email := mofaStockFixtureEmail
		acc := mofaStockFixtureAccount(mofaWriteAccountID, email, email, state, mofaWriteGroupID)
		acc["schedulable"] = true
		if state == "active" {
			acc["temp_unschedulable_until"] = time.Now().Add(time.Hour).Unix()
			acc["temp_unschedulable_reason"] = "OAuth 401: error"
		}
		client, calls := mofaStockFixture(t, mofaStockFixtureGroups(), []map[string]any{acc})
		var blocked bool
		result, err := client.lookupStockAccountState(context.Background(), email, &blocked)
		if !blocked || calls.Load() != 1 || result.Schedulable != nil || (err != nil) != (state == "error") {
			t.Fatal("expected unknown", state, result, err)
		}
	}
}

func TestMofaToolbarSchedulingReceipt(t *testing.T) {
	for _, s := range []string{"confirmed", "local", "conflict", "unconfirmed"} {
		w := httptest.NewRecorder()
		serveMofaToolbarImport(w, true, func(func(string)) (map[string]interface{}, error) {
			return map[string]interface{}{"status": "skipped", "accountId": 1, "groupId": 7, "inTargetGroup": true, "schedulingSync": s, "schedulingNotice": "unsafe-fixture"}, nil
		})
		if w.Code != 200 || !strings.Contains(w.Body.String(), mofaSchedulingNotice(s)) || strings.Contains(w.Body.String(), "unsafe-fixture") {
			t.Fatal("unverified toolbar notice", s)
		}
	}
}

func TestMofaSchedulingUnavailableOrStaleDetail(t *testing.T) {
	email := mofaStockFixtureEmail
	for _, tc := range []string{"network error", "missing flag", "invalid cooldown", "workspace mismatch", "not in group", "readback failed"} {
		t.Run(tc, func(t *testing.T) {
			current := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
			read := func(account any) mofaWriteStep {
				return mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: account}
			}
			steps := []mofaWriteStep{read(current)}
			switch tc {
			case "network error":
				steps[0] = read(http.StatusBadGateway)
			case "missing flag":
				delete(current, "schedulable")
			case "invalid cooldown":
				current["temp_unschedulable_until"] = "invalid"
			case "workspace mismatch":
				current["credentials"].(map[string]any)["chatgpt_account_id"] = "wrong"
			case "not in group":
				current["group_ids"] = []int64{5}
			case "readback failed":
				steps = append(steps, mofaWriteOpenSchedulingStep(t, current), read(current))
			}
			client := mofaWriteFixture(t, steps...)
			result, err := client.openStockScheduling(context.Background(), email, mofaStockResult{Action: "skipped", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID, workspaceID: mofaWriteWorkspace})
			if err == nil || result != (mofaStockResult{}) {
				t.Fatal("unverified readback reported success")
			}
		})
	}
}
