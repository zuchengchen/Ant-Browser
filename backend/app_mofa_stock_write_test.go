package backend

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	mofaWriteAccountID  = 31
	mofaWriteGroupID    = 7
	mofaWriteProxyID    = 13
	mofaWriteWorkspace  = "fixture-workspace"
	mofaWriteLabel      = "workspace-label@example.invalid"
	mofaWriteExpiry     = 32472144000
	mofaWriteAccountURL = "/admin/accounts/31"
)

type mofaWriteStep struct {
	method, path string
	data         any
	check        func(*http.Request, map[string]any)
}

func mofaWriteFixture(t *testing.T, steps ...mofaWriteStep) *mofaClient {
	t.Helper()
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		index := int(requests.Add(1)) - 1
		if index >= len(steps) {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		step := steps[index]
		if r.Method != step.method || r.URL.Path != "/api/v1"+step.path || r.Header.Get("Authorization") != "Bearer fixture-admin-session" {
			t.Errorf("request %d = %s %s", index, r.Method, r.URL.Path)
		}
		var body map[string]any
		if r.Method != http.MethodGet {
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("request %d did not send a JSON body", index)
			}
		} else if r.ContentLength != 0 {
			t.Errorf("request %d sent a GET body", index)
		}
		if step.check != nil {
			step.check(r, body)
		}
		w.Header().Set("Content-Type", "application/json")
		if status, ok := step.data.(int); ok {
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": status, "message": "fixture-sensitive-response"})
			return
		}
		if err := json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": step.data}); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(func() {
		server.Close()
		if int(requests.Load()) != len(steps) {
			t.Errorf("made %d requests, expected %d", requests.Load(), len(steps))
		}
	})
	return &mofaClient{site: server.URL, http: server.Client(), jwt: "fixture-admin-session"}
}

func mofaWriteGroupStep() mofaWriteStep {
	return mofaWriteStep{method: http.MethodGet, path: "/admin/groups/7", data: mofaStockFixtureGroups()[3]}
}

func mofaWriteAuthURL() string {
	query := url.Values{
		"state": {"fixture-state"}, "response_type": {"code"}, "client_id": {"fixture-client"},
		"code_challenge": {strings.Repeat("A", 43)}, "code_challenge_method": {"S256"}, "redirect_uri": {mofaOAuthRedirectURI},
	}
	return "https://auth.openai.com/oauth/authorize?" + query.Encode()
}

func mofaWriteLinkStep(t *testing.T, proxy any) mofaWriteStep {
	t.Helper()
	return mofaWriteStep{method: http.MethodPost, path: "/admin/openai/generate-auth-url", data: map[string]string{
		"auth_url": mofaWriteAuthURL(), "session_id": "fixture-session",
	}, check: func(_ *http.Request, body map[string]any) {
		if body["redirect_uri"] != mofaOAuthRedirectURI || body["proxy_id"] != proxy {
			t.Error("authorization link used the wrong redirect or proxy")
		}
	}}
}

func mofaWriteExchangeStep(t *testing.T, grant any, proxy any) mofaWriteStep {
	t.Helper()
	return mofaWriteStep{method: http.MethodPost, path: "/admin/openai/exchange-code", data: grant, check: func(_ *http.Request, body map[string]any) {
		if body["redirect_uri"] != mofaOAuthRedirectURI || body["proxy_id"] != proxy ||
			body["session_id"] != "fixture-session" || body["state"] != "fixture-state" || body["code"] != "fixture-code" {
			t.Error("authorization exchange did not match the original request")
		}
	}}
}

func mofaWriteGrantFixture(email, workspace string) mofaStockOAuthGrant {
	return mofaStockOAuthGrant{
		AccessToken: "fixture-access", RefreshToken: "fixture-refresh", IDToken: "fixture-id-token",
		Email: email, ChatGPTAccountID: workspace, ExpiresAt: mofaWriteExpiry, ClientID: "fixture-client", PrivacyMode: "training_off",
	}
}

func mofaWriteAccountFixture(status, name, email, workspace string, proxyID any, groups ...int64) map[string]any {
	account := mofaStockFixtureAccount(mofaWriteAccountID, name, email, status, groups...)
	account["proxy_id"] = proxyID
	account["schedulable"] = false
	account["concurrency"] = mofaStockDefaultConcurrency
	credentials := account["credentials"].(map[string]any)
	credentials["chatgpt_account_id"] = workspace
	credentials["expires_at"] = mofaWriteExpiry
	if status == "error" || status == "inactive" {
		account["error_message"] = "Token revoked (401): fixture"
	}
	return account
}

func mofaWriteOpenSchedulingStep(t *testing.T, after map[string]any) mofaWriteStep {
	t.Helper()
	return mofaWriteStep{method: http.MethodPost, path: mofaWriteAccountURL + "/schedulable", data: after, check: func(_ *http.Request, body map[string]any) {
		if len(body) != 1 || body["schedulable"] != true {
			t.Error("did not open MOFA scheduling through the native endpoint")
		}
	}}
}

func mofaWriteCloneAccount(account map[string]any) map[string]any {
	cloned := maps.Clone(account)
	if creds, ok := account["credentials"].(map[string]any); ok {
		cloned["credentials"] = maps.Clone(creds)
	}
	return cloned
}

func mofaWriteAccountConcurrency(account map[string]any, concurrency int) map[string]any {
	cloned := mofaWriteCloneAccount(account)
	cloned["concurrency"] = concurrency
	return cloned
}

func mofaWriteSetConcurrencyStep(t *testing.T, after map[string]any) mofaWriteStep {
	t.Helper()
	return mofaWriteStep{method: http.MethodPut, path: mofaWriteAccountURL, data: after, check: func(_ *http.Request, body map[string]any) {
		if len(body) != 1 || body["concurrency"] != float64(mofaStockConcurrency) {
			t.Error("did not set MOFA concurrency from 10 to 50")
		}
	}}
}

func mofaWriteFinishConcurrencySteps(t *testing.T, opened map[string]any) []mofaWriteStep {
	t.Helper()
	ready := mofaWriteAccountConcurrency(opened, mofaStockConcurrency)
	return []mofaWriteStep{
		mofaWriteSetConcurrencyStep(t, ready),
		{method: http.MethodGet, path: mofaWriteAccountURL, data: ready},
	}
}

func mofaWriteCreateSteps(t *testing.T) []mofaWriteStep {
	t.Helper()
	email := mofaStockFixtureEmail
	saved := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	opened := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	opened["schedulable"] = true
	return append([]mofaWriteStep{mofaWriteLinkStep(t, nil), mofaWriteGroupStep(),
		mofaWriteExchangeStep(t, mofaWriteGrantFixture(email, mofaWriteWorkspace), nil),
		mofaWriteStep{method: http.MethodGet, path: "/admin/groups/all", data: mofaStockFixtureGroups()},
		mofaWriteStep{method: http.MethodGet, path: "/admin/accounts", data: map[string]any{
			"items": []any{}, "total": 0, "page": 1, "page_size": 100, "pages": 1,
		}},
		mofaWriteStep{method: http.MethodPost, path: "/admin/accounts", data: map[string]int64{"id": mofaWriteAccountID}, check: func(r *http.Request, body map[string]any) {
			key := r.Header.Get("Idempotency-Key")
			if !strings.HasPrefix(key, "ant-mofa-") || strings.Contains(key, "fixture-session") || body["proxy_id"] != nil ||
				body["name"] != email || body["type"] != "oauth" || body["platform"] != "openai" || body["schedulable"] != true ||
				body["concurrency"] != float64(mofaStockConcurrency) ||
				!reflect.DeepEqual(body["group_ids"], []any{float64(mofaWriteGroupID)}) {
				t.Error("create request did not target an idempotent OpenAI account creation in the expected group")
			}
			credentials, _ := body["credentials"].(map[string]any)
			if credentials["email"] != email || credentials["chatgpt_account_id"] != mofaWriteWorkspace ||
				credentials["refresh_token"] != "fixture-refresh" || credentials["expires_at"] != float64(mofaWriteExpiry) {
				t.Error("write omitted verified OpenAI grant properties")
			}
		}},
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: saved},
		mofaWriteOpenSchedulingStep(t, opened),
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: opened},
	}, mofaWriteFinishConcurrencySteps(t, opened)...)
}

func TestMofaStockOAuthCreatesAfterVerification(t *testing.T) {
	email := mofaStockFixtureEmail
	client := mofaWriteFixture(t, mofaWriteCreateSteps(t)...)
	flow, err := client.startStockOAuth(context.Background(), nil)
	if err != nil || flow.AuthURL != mofaWriteAuthURL() || flow.State != "fixture-state" {
		t.Fatalf("authorization link not prepared (%v)", err)
	}
	result, err := client.completeStockOAuth(context.Background(), flow, "fixture-code", flow.State, email, mofaStockResult{Action: "creation_required", GroupID: mofaWriteGroupID})
	if err != nil || result.Action != "imported" || result.AccountID != mofaWriteAccountID || !result.InTargetGroup ||
		result.SearchHint != email || result.Schedulable == nil || !*result.Schedulable {
		t.Fatalf("created account confirmation = %+v, err = %v", result, err)
	}
}

func TestMofaStockOAuthRestartRequiresFreshSessionAndState(t *testing.T) {
	proxyID := int64(mofaWriteProxyID)
	for _, test := range []struct {
		name, state, session, client string
		valid                        bool
	}{
		{"new authorization", "expired-state", "expired-session", "fixture-client", true},
		{"repeated state", "fixture-state", "expired-session", "fixture-client", false},
		{"repeated session", "expired-state", "fixture-session", "fixture-client", false},
		{"different client", "expired-state", "expired-session", "other-client", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := mofaWriteFixture(t, mofaWriteLinkStep(t, float64(proxyID)))
			expired := mofaStockOAuth{State: test.state, sessionID: test.session, clientID: test.client, proxyID: &proxyID}
			fresh, err := client.restartStockOAuth(context.Background(), expired)
			if !test.valid {
				if !errors.Is(err, errMofaStockOAuthLink) || fresh != (mofaStockOAuth{}) {
					t.Fatalf("unsafe replacement link was accepted: %v", err)
				}
				return
			}
			if err != nil || fresh.State != "fixture-state" || fresh.sessionID != "fixture-session" || !mofaStockEqualPointer(fresh.proxyID, expired.proxyID) {
				t.Fatalf("authorization did not restart on the same proxy: %v", err)
			}
		})
	}
}

func TestMofaStockOAuthRenewsOriginalAccountAndAddsGroup(t *testing.T) {
	email := mofaStockFixtureEmail
	old := mofaWriteAccountFixture("error", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34)
	old["schedulable"] = true
	latest := mofaWriteAccountFixture("error", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, 52)
	latest["schedulable"] = true
	renewed := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, 52)
	saved := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, 52, mofaWriteGroupID)
	opened := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, 52, mofaWriteGroupID)
	opened["schedulable"] = true
	client := mofaWriteFixture(t, append([]mofaWriteStep{
		{method: http.MethodGet, path: mofaWriteAccountURL, data: old},
		mofaWriteLinkStep(t, float64(mofaWriteProxyID)), mofaWriteGroupStep(),
		{method: http.MethodGet, path: mofaWriteAccountURL, data: old},
		mofaWriteExchangeStep(t, mofaWriteGrantFixture(email, mofaWriteWorkspace), float64(mofaWriteProxyID)),
		{method: http.MethodGet, path: mofaWriteAccountURL, data: latest},
		{method: http.MethodPost, path: mofaWriteAccountURL + "/apply-oauth-credentials", data: map[string]int64{"id": mofaWriteAccountID}, check: func(_ *http.Request, body map[string]any) {
			if len(body) != 3 || body["type"] != "oauth" || body["credentials"] == nil || body["extra"] == nil {
				t.Error("renewal sent fields outside the native OAuth update")
			}
		}},
		{method: http.MethodGet, path: mofaWriteAccountURL, data: renewed},
		{method: http.MethodPut, path: mofaWriteAccountURL, data: saved, check: func(_ *http.Request, body map[string]any) {
			if body["schedulable"] != nil || body["concurrency"] != nil ||
				!reflect.DeepEqual(body["group_ids"], []any{float64(34), float64(52), float64(mofaWriteGroupID)}) {
				t.Error("group update did not preserve the latest group membership")
			}
		}},
		{method: http.MethodGet, path: mofaWriteAccountURL, data: saved},
		mofaWriteOpenSchedulingStep(t, opened),
		{method: http.MethodGet, path: mofaWriteAccountURL, data: opened},
	}, mofaWriteFinishConcurrencySteps(t, opened)...)...)
	target := mofaStockResult{Action: "reauthorization_required", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID, workspaceID: mofaWriteWorkspace}
	proxyID, err := client.stockOAuthProxyID(context.Background(), email, target)
	if err != nil || proxyID == nil || *proxyID != mofaWriteProxyID {
		t.Fatalf("existing proxy not resolved (%v)", err)
	}
	flow, err := client.startStockOAuth(context.Background(), proxyID)
	if err != nil {
		t.Fatal(err)
	}
	*proxyID = 14 // The flow retains the proxy used to generate its link.
	result, err := client.completeStockOAuth(context.Background(), flow, "fixture-code", flow.State, email, target)
	if err != nil || result.Action != "reauthorized" || result.AccountID != mofaWriteAccountID || !result.InTargetGroup ||
		result.SearchHint != mofaWriteLabel || result.Schedulable == nil || !*result.Schedulable {
		t.Fatalf("renewed account confirmation = %+v, err = %v", result, err)
	}
}

func TestMofaStockOAuthRenewalReadback(t *testing.T) {
	email := mofaStockFixtureEmail
	account := func(status string, proxyID int, groupIDs ...int64) map[string]any {
		return mofaWriteAccountFixture(status, mofaWriteLabel, email, mofaWriteWorkspace, proxyID, groupIDs...)
	}
	previous := account("error", mofaWriteProxyID, 34, mofaWriteGroupID)
	previous["schedulable"] = true
	rejectedExpired := account("error", mofaWriteProxyID, 34, mofaWriteGroupID)
	rejectedExpired["credentials"].(map[string]any)["expires_at"] = 1
	rejectedExpired["error_message"] = mofaStockFixtureExpired401
	upstreamRevoked := account("error", mofaWriteProxyID, 34, mofaWriteGroupID)
	upstreamRevoked["error_message"] = mofaStockFixtureUpstreamRevoked401
	upstreamAuth401 := account("error", mofaWriteProxyID, 34, mofaWriteGroupID)
	upstreamAuth401["error_message"] = mofaStockFixtureUpstreamAuth401
	renewed := account("active", mofaWriteProxyID, 34, mofaWriteGroupID)
	renewed["schedulable"] = true
	stale := account("active", mofaWriteProxyID, 34, mofaWriteGroupID)
	stale["credentials"].(map[string]any)["expires_at"] = mofaWriteExpiry - 3600

	for _, tt := range []struct {
		name          string
		before, after map[string]any
		want          error
	}{
		{"scheduling disabled when error clears", previous, renewed, nil},
		{"provider rejected expired token", rejectedExpired, renewed, nil},
		{"upstream revoked token before expiry with scheduling disabled", upstreamRevoked, renewed, nil},
		{"upstream authentication failed without code", upstreamAuth401, renewed, nil},
		{"changed proxy", previous, account("active", mofaWriteProxyID+1, 34, mofaWriteGroupID), errMofaStockRenewalSettings},
		{"lost original group", previous, account("active", mofaWriteProxyID, mofaWriteGroupID), errMofaStockRenewalSettings},
		{"stale credentials", previous, stale, errMofaStockReauthorize},
	} {
		t.Run(tt.name, func(t *testing.T) {
			steps := []mofaWriteStep{
				{method: http.MethodGet, path: mofaWriteAccountURL, data: tt.before},
				{method: http.MethodPost, path: mofaWriteAccountURL + "/apply-oauth-credentials", data: map[string]int64{"id": mofaWriteAccountID}},
				{method: http.MethodGet, path: mofaWriteAccountURL, data: tt.after},
			}
			if tt.want == nil {
				steps = append(steps, mofaWriteFinishConcurrencySteps(t, tt.after)...)
			}
			client := mofaWriteFixture(t, steps...)
			target := mofaStockResult{AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID, workspaceID: mofaWriteWorkspace}
			proxyID := int64(mofaWriteProxyID)
			flow := mofaStockOAuth{proxyID: &proxyID}
			result, err := client.reauthorizeStockOAuthAccount(context.Background(), email, target, flow, mofaWriteGrantFixture(email, mofaWriteWorkspace))
			if !errors.Is(err, tt.want) {
				t.Fatalf("renewal readback yielded %v, expected %v", err, tt.want)
			}
			if tt.want == nil && (result.Action != "reauthorized" || !result.InTargetGroup || result.Schedulable == nil || !*result.Schedulable) {
				t.Fatalf("renewal confirmation = %+v", result)
			}
		})
	}
}

func TestMofaStockOAuthRenewalOpensScheduling(t *testing.T) {
	email := mofaStockFixtureEmail
	before := mofaWriteAccountFixture("error", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, mofaWriteGroupID)
	closed := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, mofaWriteGroupID)
	opened := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, mofaWriteGroupID)
	opened["schedulable"] = true
	client := mofaWriteFixture(t, append([]mofaWriteStep{
		{method: http.MethodGet, path: mofaWriteAccountURL, data: before},
		{method: http.MethodPost, path: mofaWriteAccountURL + "/apply-oauth-credentials", data: map[string]int64{"id": mofaWriteAccountID}},
		{method: http.MethodGet, path: mofaWriteAccountURL, data: closed},
		mofaWriteOpenSchedulingStep(t, opened),
		{method: http.MethodGet, path: mofaWriteAccountURL, data: opened},
	}, mofaWriteFinishConcurrencySteps(t, opened)...)...)
	target := mofaStockResult{AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID, workspaceID: mofaWriteWorkspace}
	proxyID := int64(mofaWriteProxyID)
	result, err := client.reauthorizeStockOAuthAccount(context.Background(), email, target, mofaStockOAuth{proxyID: &proxyID}, mofaWriteGrantFixture(email, mofaWriteWorkspace))
	if err != nil || result.Action != "reauthorized" || result.Schedulable == nil || !*result.Schedulable {
		t.Fatalf("renewal confirmation = %+v, err = %v", result, err)
	}
}

func TestMofaStockCreateOpensDefaultScheduling(t *testing.T) {
	email := mofaStockFixtureEmail
	closed := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	opened := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	opened["schedulable"] = true
	client := mofaWriteFixture(t, append([]mofaWriteStep{mofaWriteLinkStep(t, nil), mofaWriteGroupStep(),
		mofaWriteExchangeStep(t, mofaWriteGrantFixture(email, mofaWriteWorkspace), nil),
		{method: http.MethodGet, path: "/admin/groups/all", data: mofaStockFixtureGroups()},
		{method: http.MethodGet, path: "/admin/accounts", data: map[string]any{
			"items": []any{}, "total": 0, "page": 1, "page_size": 100, "pages": 1,
		}},
		{method: http.MethodPost, path: "/admin/accounts", data: map[string]int64{"id": mofaWriteAccountID}, check: func(_ *http.Request, body map[string]any) {
			if body["schedulable"] != true || body["concurrency"] != float64(mofaStockConcurrency) {
				t.Error("create request did not request scheduling and concurrency 50")
			}
		}},
		{method: http.MethodGet, path: mofaWriteAccountURL, data: closed},
		mofaWriteOpenSchedulingStep(t, opened),
		{method: http.MethodGet, path: mofaWriteAccountURL, data: opened},
	}, mofaWriteFinishConcurrencySteps(t, opened)...)...)
	flow, err := client.startStockOAuth(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := client.completeStockOAuth(context.Background(), flow, "fixture-code", flow.State, email, mofaStockResult{Action: "creation_required", GroupID: mofaWriteGroupID})
	if err != nil || result.Action != "imported" || result.Schedulable == nil || !*result.Schedulable {
		t.Fatalf("created account confirmation = %+v, err = %v", result, err)
	}
}

func TestMofaStockOAuthRejectsUnverifiedCallbacks(t *testing.T) {
	validURL := mofaWriteAuthURL()
	if state, clientID := parseMofaStockAuthorizationURL(validURL); state != "fixture-state" || clientID != "fixture-client" {
		t.Fatal("stock authorization URL rejected")
	}
	for _, invalid := range []string{
		strings.Replace(validURL, "auth.openai.com", "auth.openai.com.example.invalid", 1),
		strings.Replace(validURL, "auth.openai.com", "foreign@auth.openai.com", 1),
		strings.Replace(validURL, "1455", "1445", 1),
		strings.Replace(validURL, "S256", "plain", 1),
		validURL + "&state=another", validURL + "#fragment",
	} {
		if state, clientID := parseMofaStockAuthorizationURL(invalid); state != "" || clientID != "" {
			t.Errorf("unexpectedly accepted an invalid authorization URL")
		}
	}
	client := mofaWriteFixture(t)
	flow := mofaStockOAuth{State: "fixture-state", sessionID: "fixture-session", clientID: "fixture-client"}
	_, err := client.completeStockOAuth(context.Background(), flow, "fixture-code", "unrelated-state", mofaStockFixtureEmail, mofaStockResult{
		Action: "creation_required", GroupID: mofaWriteGroupID,
	})
	if !errors.Is(err, errMofaStockOAuthCallback) {
		t.Fatalf("wrong state yielded %v", err)
	}
}

func TestMofaStockOAuthExchangeRequiresConfirmedEmail(t *testing.T) {
	wrongClient := mofaWriteGrantFixture(mofaStockFixtureEmail, mofaWriteWorkspace)
	wrongClient.ClientID = "other-client"
	for _, test := range []struct {
		name  string
		grant any
		want  error
	}{
		{"wrong email", mofaWriteGrantFixture("other@example.invalid", mofaWriteWorkspace), errMofaStockOAuthIdentity},
		{"missing email", mofaWriteGrantFixture("", mofaWriteWorkspace), errMofaStockOAuthIdentity},
		{"different OAuth client", wrongClient, errMofaStockOAuthExchange},
		{"private remote error", http.StatusBadRequest, errMofaStockOAuthExchange},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := mofaWriteFixture(t, mofaWriteGroupStep(), mofaWriteExchangeStep(t, test.grant, nil))
			flow := mofaStockOAuth{State: "fixture-state", sessionID: "fixture-session", clientID: "fixture-client"}
			_, err := client.completeStockOAuth(context.Background(), flow, "fixture-code", flow.State, mofaStockFixtureEmail, mofaStockResult{
				Action: "creation_required", GroupID: mofaWriteGroupID,
			})
			if !errors.Is(err, test.want) || strings.Contains(err.Error(), "fixture-sensitive-response") {
				t.Fatalf("expected the sanitized OAuth error, got %v", err)
			}
		})
	}
}

func TestMofaStockOAuthRenewalGuardsAccountState(t *testing.T) {
	email := mofaStockFixtureEmail
	old := mofaWriteAccountFixture("error", mofaWriteLabel, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	for _, test := range []struct {
		name  string
		steps []mofaWriteStep
		want  error
	}{
		{"changed proxy", []mofaWriteStep{{method: http.MethodGet, path: mofaWriteAccountURL, data: mofaWriteAccountFixture("error", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID)}}, errMofaStockTargetChanged},
		{"explicitly inactive", []mofaWriteStep{{method: http.MethodGet, path: mofaWriteAccountURL, data: mofaWriteAccountFixture("inactive", mofaWriteLabel, email, mofaWriteWorkspace, nil)}}, errMofaStockOAuthInactive},
		{"different OAuth workspace", []mofaWriteStep{
			{method: http.MethodGet, path: mofaWriteAccountURL, data: old},
			mofaWriteExchangeStep(t, mofaWriteGrantFixture(email, "other-workspace"), nil),
			{method: http.MethodGet, path: mofaWriteAccountURL, data: old},
		}, errMofaStockOAuthWorkspace},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := mofaWriteFixture(t, append([]mofaWriteStep{mofaWriteGroupStep()}, test.steps...)...)
			flow := mofaStockOAuth{State: "fixture-state", sessionID: "fixture-session", clientID: "fixture-client"}
			target := mofaStockResult{Action: "reauthorization_required", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID, workspaceID: mofaWriteWorkspace}
			_, err := client.completeStockOAuth(context.Background(), flow, "fixture-code", flow.State, email, target)
			if !errors.Is(err, test.want) {
				t.Fatalf("renewal yielded %v, expected %v", err, test.want)
			}
		})
	}
}

func TestMofaStockLegacyOAuthNeedsWorkspace(t *testing.T) {
	email := mofaStockFixtureEmail
	legacy := mofaWriteAccountFixture("error", email, "", "", mofaWriteProxyID)
	identified := mofaWriteAccountFixture("error", email, "", mofaWriteWorkspace, mofaWriteProxyID)
	client := mofaWriteFixture(t,
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: legacy},
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: identified},
	)
	target := mofaStockResult{Action: "reauthorization_required", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID}
	if _, err := client.stockOAuthProxyID(context.Background(), email, target); !errors.Is(err, errMofaStockLegacyOAuth) {
		t.Fatalf("legacy record without a workspace yielded %v", err)
	}
	if proxyID, err := client.stockOAuthProxyID(context.Background(), email, target); err != nil || proxyID == nil || *proxyID != mofaWriteProxyID {
		t.Fatalf("legacy record with a workspace could not start renewal (%v)", err)
	}
}

func TestMofaStockRefreshAndReadback(t *testing.T) {
	email := mofaStockFixtureEmail
	ready := mofaWriteAccountFixture("inactive", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, mofaWriteGroupID)
	delete(ready, "error_message")
	ready["schedulable"] = true
	ready["concurrency"] = mofaStockConcurrency
	expired := mofaWriteCloneAccount(ready)
	expired["credentials"].(map[string]any)["expires_at"] = "2020-01-01T00:00:00Z"
	lookup, _ := mofaStockFixture(t, mofaStockFixtureGroups(), []map[string]any{expired})
	target, err := lookup.lookupStockAccount(context.Background(), email)
	if err != nil || target.Action != "refresh_required" || !target.InTargetGroup {
		t.Fatalf("refresh lookup yielded %+v, %v", target, err)
	}
	read := func(data any) mofaWriteStep {
		return mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: data}
	}
	refresh := mofaWriteStep{method: http.MethodPost, path: mofaWriteAccountURL + "/refresh", data: ready, check: func(_ *http.Request, body map[string]any) {
		if len(body) != 0 {
			t.Error("refresh should use only the server's stored credentials")
		}
	}}
	failed := refresh
	failed.data = http.StatusBadGateway
	missingExpiry := mofaWriteCloneAccount(ready)
	delete(missingExpiry["credentials"].(map[string]any), "expires_at")
	changedWorkspace := mofaWriteCloneAccount(ready)
	changedWorkspace["credentials"].(map[string]any)["chatgpt_account_id"] = "different"
	reactivated := mofaWriteCloneAccount(ready)
	reactivated["status"] = "active"
	removed := mofaWriteCloneAccount(expired)
	removed["group_ids"] = []int64{34}
	lostGroup := mofaWriteCloneAccount(ready)
	lostGroup["group_ids"] = []int64{mofaWriteGroupID}
	revoked := mofaWriteCloneAccount(expired)
	revoked["error_message"] = mofaStockFixtureUpstreamRevoked401
	for _, tc := range []struct {
		name  string
		steps []mofaWriteStep
		want  error
	}{
		{"inactive in target group", []mofaWriteStep{read(expired), refresh, read(ready)}, nil},
		{"already refreshed before write", []mofaWriteStep{read(ready)}, nil},
		{"workspace changed before write", []mofaWriteStep{read(changedWorkspace)}, errMofaStockTargetChanged},
		{"removed from target group before write", []mofaWriteStep{read(removed)}, errMofaStockTargetChanged},
		{"authorization revoked before write", []mofaWriteStep{read(revoked)}, errMofaStockTargetChanged},
		{"refresh failed without retry", []mofaWriteStep{read(expired), failed}, errMofaStockRefresh},
		{"still expired despite success", []mofaWriteStep{read(expired), refresh, read(expired)}, errMofaStockRefresh},
		{"missing expiry after refresh", []mofaWriteStep{read(expired), refresh, read(missingExpiry)}, errMofaStockRefresh},
		{"workspace changed after refresh", []mofaWriteStep{read(expired), refresh, read(changedWorkspace)}, errMofaStockRefresh},
		{"lost original group after refresh", []mofaWriteStep{read(expired), refresh, read(lostGroup)}, errMofaStockRefresh},
		{"inactive status lost", []mofaWriteStep{read(expired), refresh, read(reactivated)}, errMofaStockRefresh},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := mofaWriteFixture(t, append([]mofaWriteStep{mofaWriteGroupStep()}, tc.steps...)...)
			result, err := client.addStockTargetGroup(context.Background(), email, target)
			if !errors.Is(err, tc.want) || (err != nil && (result != (mofaStockResult{}) || strings.Contains(err.Error(), "fixture-sensitive-response"))) {
				t.Fatalf("refresh returned %+v, %v, want %v", result, err, tc.want)
			}
			if err == nil && (result.Action != "skipped" || !result.InTargetGroup || result.AccountID != target.AccountID) {
				t.Fatalf("unexpected refreshed result: %+v", result)
			}
		})
	}
}

func TestMofaStockGroupUpdateAndReadback(t *testing.T) {
	email := mofaStockFixtureEmail
	old := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34)
	old["schedulable"] = true
	saved := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34, mofaWriteGroupID)
	saved["schedulable"] = true
	ready := mofaWriteAccountConcurrency(saved, mofaStockConcurrency)
	client := mofaWriteFixture(t, append([]mofaWriteStep{mofaWriteGroupStep(),
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: old},
		mofaWriteStep{method: http.MethodPut, path: mofaWriteAccountURL, data: saved, check: func(_ *http.Request, body map[string]any) {
			if body["schedulable"] != nil || body["concurrency"] != nil ||
				!reflect.DeepEqual(body["group_ids"], []any{float64(34), float64(mofaWriteGroupID)}) {
				t.Error("group-only update did not send exactly the expected memberships")
			}
		}},
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: saved},
	}, append(mofaWriteFinishConcurrencySteps(t, saved),
		mofaWriteGroupStep(), mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: ready},
	)...)...)
	target := mofaStockResult{Action: "group_required", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID}
	for _, action := range []string{"group_added", "skipped"} {
		result, err := client.addStockTargetGroup(context.Background(), email, target)
		if err != nil || result.Action != action || !result.InTargetGroup || result.AccountID != mofaWriteAccountID ||
			result.Schedulable == nil || !*result.Schedulable {
			t.Fatalf("group update confirmation = %+v, err = %v", result, err)
		}
	}
}

func TestMofaStockGroupRejectsUnverifiedNameAndUnconfirmedWrite(t *testing.T) {
	email := mofaStockFixtureEmail
	legacy := mofaWriteAccountFixture("active", email, "", mofaWriteWorkspace, nil, 34)
	old := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, 34)
	changed := mofaWriteAccountFixture("active", mofaWriteLabel, email, mofaWriteWorkspace, mofaWriteProxyID, mofaWriteGroupID)
	client := mofaWriteFixture(t, mofaWriteGroupStep(), mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: legacy}, mofaWriteGroupStep(),
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: old},
		mofaWriteStep{method: http.MethodPut, path: mofaWriteAccountURL, data: changed},
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: changed},
	)
	target := mofaStockResult{Action: "group_required", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID}
	for _, want := range []error{errMofaStockLegacyGroup, errMofaStockGroupWrite} {
		result, err := client.addStockTargetGroup(context.Background(), email, target)
		if !errors.Is(err, want) || result != (mofaStockResult{}) {
			t.Fatalf("unsafe group write yielded %+v and %v, expected %v", result, err, want)
		}
	}
}

func TestMofaStockSetsConcurrencyAfterImport(t *testing.T) {
	email := mofaStockFixtureEmail
	current := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	current["schedulable"] = true
	client := mofaWriteFixture(t, append([]mofaWriteStep{
		{method: http.MethodGet, path: mofaWriteAccountURL, data: current},
	}, mofaWriteFinishConcurrencySteps(t, current)...)...)
	result, err := client.openStockScheduling(context.Background(), email, mofaStockResult{
		Action: "skipped", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID,
	})
	if err != nil || result.Action != "skipped" || result.Schedulable == nil || !*result.Schedulable {
		t.Fatalf("concurrency confirmation = %+v, err = %v", result, err)
	}
}

func TestMofaStockSkipsConcurrencyWhenAlreadySet(t *testing.T) {
	email := mofaStockFixtureEmail
	ready := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	ready["schedulable"] = true
	ready["concurrency"] = mofaStockConcurrency
	client := mofaWriteFixture(t, mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: ready})
	result, err := client.openStockScheduling(context.Background(), email, mofaStockResult{
		Action: "skipped", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID,
	})
	if err != nil || result.Action != "skipped" || result.Schedulable == nil || !*result.Schedulable {
		t.Fatalf("ready concurrency confirmation = %+v, err = %v", result, err)
	}
}

func TestMofaStockRejectsUnconfirmedConcurrency(t *testing.T) {
	email := mofaStockFixtureEmail
	current := mofaWriteAccountFixture("active", email, email, mofaWriteWorkspace, nil, mofaWriteGroupID)
	current["schedulable"] = true
	client := mofaWriteFixture(t,
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: current},
		mofaWriteSetConcurrencyStep(t, current),
		mofaWriteStep{method: http.MethodGet, path: mofaWriteAccountURL, data: current},
	)
	result, err := client.openStockScheduling(context.Background(), email, mofaStockResult{
		Action: "skipped", AccountID: mofaWriteAccountID, GroupID: mofaWriteGroupID,
	})
	if !errors.Is(err, errMofaStockConcurrency) || result != (mofaStockResult{}) {
		t.Fatalf("unconfirmed concurrency yielded %+v and %v", result, err)
	}
}
