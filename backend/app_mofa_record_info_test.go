package backend

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"
)

func TestMofaRecordInfoReadBatch(t *testing.T) {
	const (
		present   = "present@example.invalid"
		missing   = "missing@example.invalid"
		ambiguous = "ambiguous@example.invalid"
		blocked   = "blocked@example.invalid"
		inactive  = "inactive@example.invalid"
		malformed = "malformed@example.invalid"
	)
	now := time.Date(2032, 2, 2, 0, 0, 0, 0, time.UTC)
	subscribed := mofaStockFixtureAccount(1, "OAuth label", "  PRESENT@Example.Invalid  ", "active", 8)
	credentials := subscribed["credentials"].(map[string]any)
	credentials["plan_type"] = "pro-lite"
	credentials["subscription_expires_at"] = "2032-03-30T17:00:00Z"
	credentials["subscription_is_delinquent"] = true
	subscribed["schedulable"] = false
	subscribed["temp_unschedulable_until"] = "2032-02-03T00:00:00Z"
	subscribed["temp_unschedulable_reason"] = `{"status_code":429}`
	subscribed["extra"] = map[string]any{
		"codex_7d_used_percent":                  23.25,
		"codex_7d_reset_at":                      "2032-02-05T00:00:00Z",
		"codex_reset_credit_owner_changed_at_us": now.UnixMicro() - 1,
		"codex_credits_snapshot": map[string]any{
			"query_started_at_us": now.UnixMicro(),
			"credits":             map[string]any{"has_credits": true, "unlimited": false, "balance": "25000"},
		},
		"codex_reset_credit_snapshot": map[string]any{
			"query_started_at_us": now.UnixMicro(),
			"available_count":     2,
			"credits": []any{
				map[string]any{"expires_at": "2032-02-01T00:00:00Z"},
				map[string]any{"expires_at": "2032-02-03T00:00:00Z"},
			},
		},
	}
	subscribed["openai_oauth_model_policy"] = map[string]any{"verdict": "healthy", "sampled_at": "2032-02-01T00:00:00.123Z"}
	first := mofaStockFixtureAccount(2, "In import group", ambiguous, "active", 7)
	first["schedulable"] = true
	nameMatch := mofaStockFixtureAccount(3, missing, "other@example.invalid", "active", 7)
	nameMatch["schedulable"] = true
	cooldown := mofaStockFixtureAccount(4, "Cooldown", blocked, "active")
	cooldown["schedulable"] = true
	cooldown["temp_unschedulable_until"] = "2032-02-03T00:00:00Z"
	cooldown["temp_unschedulable_reason"] = `{"status_code":401}`
	disabled := mofaStockFixtureAccount(5, "Inactive", inactive, "inactive")
	disabled["schedulable"] = false
	bad := mofaStockFixtureAccount(6, "Malformed metadata", malformed, "active")
	bad["schedulable"] = true
	bad["temp_unschedulable_until"] = "unknown"
	bad["openai_oauth_model_policy"] = map[string]any{"verdict": "degraded", "sampled_at": "unknown"}
	bad["extra"] = map[string]any{
		"codex_7d_used_percent":                  "40",
		"codex_7d_reset_after_seconds":           3600,
		"codex_usage_updated_at":                 "2032-01-31T10:00:00Z",
		"codex_reset_credit_owner_changed_at_us": now.UnixMicro(),
		"codex_credits_snapshot": map[string]any{
			"query_started_at_us": now.UnixMicro() - 1,
			"credits":             map[string]any{"has_credits": true, "unlimited": false, "balance": "50000"},
		},
	}
	accounts := []map[string]any{subscribed, first, nameMatch, cooldown, disabled, bad}
	for id := 7; id <= 100; id++ {
		accounts = append(accounts, mofaStockFixtureAccount(int64(id), "Other OAuth account", fmt.Sprintf("other%d@example.invalid", id), "active"))
	}
	accounts = append(accounts, mofaStockFixtureAccount(101, "Outside import group", ambiguous, "active", 8))
	client, calls := mofaStockFixture(t, nil, accounts)
	got, err := client.readRecordInfo(context.Background(), []string{present, "PRESENT@example.invalid", missing, ambiguous, blocked, inactive, malformed}, now, mofaRecordInfoZone)
	want := map[string]map[string]any{
		present: {
			"schedulable": false, "subscription": "Pro100", "expiry_date": "2032-02-29",
			"quota": 76.75, "points": 2.5, "reset_cards": float64(1), "intelligence": "不降智",
		},
		missing:   {"schedulable": nil},
		blocked:   {"schedulable": nil},
		inactive:  {"schedulable": nil},
		malformed: {"quota": float64(100)},
	}
	if err != nil || calls.Load() != 2 || !reflect.DeepEqual(got, want) {
		t.Fatalf("readRecordInfo = %#v, %v, queries=%d; want %#v in two pages", got, err, calls.Load(), want)
	}
}

func TestMofaRecordInfoRejectsIncompleteResults(t *testing.T) {
	accounts := make([]map[string]any, 0, 101)
	for id := 1; id <= 100; id++ {
		accounts = append(accounts, mofaStockFixtureAccount(int64(id), "OAuth account", fmt.Sprintf("user%d@example.invalid", id), "active"))
	}
	accounts[0]["schedulable"] = true
	// A repeated ID on the second page invalidates the whole scan, including
	// any readings already seen and any emails not found so far.
	accounts = append(accounts, mofaStockFixtureAccount(100, "Repeated boundary", "duplicate@example.invalid", "active"))
	client, calls := mofaStockFixture(t, nil, accounts)
	got, err := client.readRecordInfo(context.Background(), []string{"user1@example.invalid", "missing@example.invalid"}, time.Now(), mofaRecordInfoZone)
	if got != nil || !errors.Is(err, errMofaStockList) || calls.Load() != 2 {
		t.Fatalf("incomplete scan returned %#v, %v after %d queries", got, err, calls.Load())
	}
}
