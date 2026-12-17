package backend

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestMofaOAuthCallback(t *testing.T) {
	for _, tc := range []struct {
		name, address string
		want          error
	}{
		{"verified", mofaOAuthRedirectURI + "?code=fixture%2Bcode&state=fixture-state", nil},
		{"wrong host", "http://127.0.0.1:1455/auth/callback?code=x&state=fixture-state", errMofaOAuthCallback},
		{"wrong path", mofaOAuthRedirectURI + "/?code=x&state=fixture-state", errMofaOAuthCallback},
		{"wrong state", mofaOAuthRedirectURI + "?code=x&state=other", errMofaOAuthCallback},
		{"missing state", mofaOAuthRedirectURI + "?code=x", errMofaOAuthCallback},
		{"duplicate state", mofaOAuthRedirectURI + "?code=x&state=fixture-state&state=other", errMofaOAuthCallback},
		{"duplicate code", mofaOAuthRedirectURI + "?code=x&code=y&state=fixture-state", errMofaOAuthCallback},
		{"malformed code", mofaOAuthRedirectURI + "?code=%zz&state=fixture-state", errMofaOAuthCallback},
		{"fragment", mofaOAuthRedirectURI + "?code=x&state=fixture-state#fragment", errMofaOAuthCallback},
		{"denied", mofaOAuthRedirectURI + "?error=access_denied&state=fixture-state", errMofaOAuthDenied},
		{"login required", mofaOAuthRedirectURI + "?error=login_required&state=fixture-state", errMofaOAuthLoginRequired},
		{"wrong login state", mofaOAuthRedirectURI + "?error=login_required&state=other", errMofaOAuthCallback},
		{"conflicting errors", mofaOAuthRedirectURI + "?error=login_required&error=access_denied&state=fixture-state", errMofaOAuthDenied},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, state, err := parseMofaOAuthCallback(tc.address, "fixture-state")
			if !errors.Is(err, tc.want) {
				t.Fatalf("callback error = %v, want %v", err, tc.want)
			}
			if err == nil && (code != "fixture+code" || state != "fixture-state") {
				t.Fatal("verified callback did not preserve the code and state")
			}
			if err != nil && (code != "" || state != "") {
				t.Fatal("unverified callback returned OAuth data")
			}
		})
	}
}

func TestMofaOAuthBrowserUsesOnlyItsMainFrame(t *testing.T) {
	for _, tc := range []struct {
		name string
		show bool
	}{
		{name: "cleanup in background"},
		{name: "keep explicitly viewed tab", show: true},
	} {
		t.Run(tc.name, func(t *testing.T) { testMofaOAuthBrowserFlow(t, "", "", tc.show) })
	}
}

func TestMofaOAuthEmailEnteredLeavesNavigationInBackground(t *testing.T) {
	for name, destination := range map[string]string{
		"unrecognized OpenAI page":   "https://auth.openai.com/fixture-sign-in-method",
		"external identity provider": "https://identity.example.invalid/sign-in",
	} {
		t.Run(name, func(t *testing.T) { testMofaOAuthBrowserFlow(t, destination, "", false) })
	}
}

func TestMofaOAuthEmailEntryTimeoutMatchesTheCurrentPage(t *testing.T) {
	for _, phase := range []string{mofaOAuthEmailEnteredPhase, mofaOAuthVerificationRequiredPhase, mofaOAuthWaitingPhase} {
		t.Run(phase, func(t *testing.T) { testMofaOAuthBrowserFlow(t, "", phase, false) })
	}
	t.Run("keep explicitly viewed tab", func(t *testing.T) {
		testMofaOAuthBrowserFlow(t, "", mofaOAuthVerificationRequiredPhase, true)
	})
}

func testMofaOAuthBrowserFlow(t *testing.T, afterEmailEntry, timeoutPhase string, showOnVerification bool) {
	t.Helper()
	const targetID = "11223344556677889900112233445566"
	const loginURL = "https://auth.openai.com/log-in"
	const emailURL = loginURL + "?fixture=1"
	const passwordURL = loginURL + "/password"
	const chooserURL = "https://auth.openai.com/choose-an-account"
	const consentURL = "https://auth.openai.com/consent"
	const email = "chat+test@example.invalid"
	flow := mofaStockOAuth{AuthURL: "https://auth.openai.com/oauth/authorize?state=fixture-state", State: "fixture-state"}
	closed := make(chan struct{}, 1)
	wrongTarget := make(chan struct{}, 1)
	requestedActivation := make(chan struct{}, 1)
	activated := make(chan struct{}, 1)
	expectedPages := []string{emailURL, passwordURL, chooserURL}
	if afterEmailEntry != "" || timeoutPhase != "" {
		expectedPages = []string{emailURL}
	}
	evaluated := make(chan struct{}, len(expectedPages))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		respond := func(call cdpMessage, result map[string]any) {
			if err := conn.WriteJSON(cdpResponse{Id: call.Id, Result: result}); err != nil {
				t.Error(err)
			}
		}
		pause := func(id, frameID, code string) {
			err := conn.WriteJSON(map[string]any{"method": "Fetch.requestPaused", "params": map[string]any{
				"requestId": id, "frameId": frameID, "resourceType": "Document", "request": map[string]any{
					"url": mofaOAuthRedirectURI + "?code=" + code + "&state=fixture-state", "method": "GET",
				},
			}})
			if err != nil {
				t.Error(err)
			}
		}
		navigateFrame := func(id, parent, loader, address string) {
			if err := conn.WriteJSON(map[string]any{"method": "Page.frameNavigated", "params": map[string]any{
				"frame": map[string]any{"id": id, "parentId": parent, "loaderId": loader, "url": address},
			}}); err != nil {
				t.Error(err)
			}
		}
		responseReceived := func(id, loader, resource, address string, headers map[string]string) {
			if err := conn.WriteJSON(map[string]any{"method": "Network.responseReceived", "params": map[string]any{
				"frameId": id, "loaderId": loader, "type": resource, "response": map[string]any{
					"url": address, "status": http.StatusForbidden, "headers": headers,
				},
			}}); err != nil {
				t.Error(err)
			}
		}
		navigateWithinFrame := func(id, address string) {
			if err := conn.WriteJSON(map[string]any{"method": "Page.navigatedWithinDocument", "params": map[string]any{
				"frameId": id, "url": address,
			}}); err != nil {
				t.Error(err)
			}
		}
		targetConfirmed := false
		worlds, evaluations := 0, 0
		challenge := map[string]string{"Cf-Mitigated": "challenge"}
		for {
			var call cdpMessage
			if conn.ReadJSON(&call) != nil {
				return
			}
			switch call.Method {
			case "Target.createTarget":
				if call.Params["background"] != true {
					t.Error("the authorization tab was not opened in the background")
				}
				respond(call, map[string]any{"targetId": targetID})
			case "Target.getTargetInfo":
				if r.URL.Path != "/devtools/browser/test" || call.Params["targetId"] != targetID {
					t.Error("attempted to confirm the tab in another browser or confirm another target")
				}
				select {
				case wrongTarget <- struct{}{}:
					respond(call, map[string]any{"targetInfo": map[string]any{"targetId": "unrelated", "type": "page"}})
					continue
				default:
				}
				targetConfirmed = true
				respond(call, map[string]any{"targetInfo": map[string]any{"targetId": targetID, "type": "page"}})
			case "Target.activateTarget":
				if !targetConfirmed || call.Params["targetId"] != targetID {
					t.Error("attempted to activate a target before confirming that it belongs to this browser")
				}
				select {
				case <-requestedActivation:
				default:
					t.Error("the authorization tab took focus without an explicit request")
				}
				select {
				case activated <- struct{}{}:
				default:
					t.Error("the authorization tab was activated more times than required")
				}
				respond(call, nil)
			case "Target.closeTarget":
				if call.Params["targetId"] != targetID {
					t.Error("attempted to close another target")
				}
				closed <- struct{}{}
				respond(call, nil)
			case "Page.getFrameTree":
				if r.URL.Path != "/devtools/page/"+targetID {
					t.Error("authorization was not attached to the new tab")
				}
				respond(call, map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": "root"}}})
			case "Fetch.enable":
				patterns, _ := call.Params["patterns"].([]any)
				if len(patterns) != 1 || patterns[0].(map[string]any)["urlPattern"] != mofaOAuthRedirectURI+"*" {
					t.Error("callback interceptor is not scoped to the loopback redirect")
				}
				respond(call, nil)
			case "Page.enable", "Network.enable":
				respond(call, nil)
			case "Page.navigate":
				if call.Params["url"] != flow.AuthURL {
					t.Error("navigation did not use the issued authorization URL")
				}
				respond(call, nil)
				navigateFrame("root", "", "blank", "about:blank")
				navigateFrame("subframe", "root", "child", chooserURL)
				navigateFrame("root", "", "authorization", flow.AuthURL)
				responseReceived("root", "authorization", "Document", flow.AuthURL, nil)
				responseReceived("subframe", "child", "Document", flow.AuthURL, challenge)
				responseReceived("root", "authorization", "XHR", flow.AuthURL, challenge)
				responseReceived("root", "untrusted", "Document", "https://auth.openai.com.example.invalid/oauth/authorize", challenge)
				navigateFrame("subframe", "root", "not-login", loginURL)
				navigateFrame("root", "subframe", "not-login", loginURL)
				navigateFrame("unrelated", "", "not-login", loginURL)
				navigateWithinFrame("subframe", loginURL)
				navigateFrame("root", "", "login", emailURL)
				navigateFrame("root", "", "login", emailURL)
			case "Page.createIsolatedWorld":
				if call.Params["frameId"] != "root" {
					t.Error("an isolated world was created outside the main frame")
				}
				worlds++
				if worlds > len(expectedPages) {
					t.Error("an unexpected page received an isolated world")
				}
				respond(call, map[string]any{"executionContextId": 30 + worlds})
			case "Runtime.evaluate":
				if evaluations >= len(expectedPages) {
					t.Error("repeated or unrelated page received an account script")
					return
				}
				address := expectedPages[evaluations]
				evaluations++
				script := mofaOAuthLoginScript
				if address == chooserURL {
					script = mofaOAuthAccountChooserScript
				}
				wantExpression := "(" + script + `)(["` + address + `","` + email + `",""])`
				if address == chooserURL {
					wantExpression = "(" + script + `)(["` + address + `","` + email + `"])`
				}
				if call.Params["contextId"] != float64(30+evaluations) || call.Params["expression"] != wantExpression {
					t.Errorf("the script for %s did not receive the verified account and its isolated world", address)
				}
				evaluated <- struct{}{}
				switch address {
				case emailURL:
					if afterEmailEntry != "" || timeoutPhase != "" {
						respond(call, map[string]any{"result": map[string]any{"value": "email_ready"}})
						if timeoutPhase != "" {
							switch timeoutPhase {
							case mofaOAuthWaitingPhase:
								navigateFrame("root", "", "consent", consentURL)
							case mofaOAuthVerificationRequiredPhase:
								navigateFrame("root", "", "verification", "https://auth.openai.com/email-verification")
							}
							continue // Let the short parent deadline expire on this page.
						}
						navigateFrame("other", "root", "subframe", afterEmailEntry)
						navigateFrame("root", "", "login", emailURL)
						navigateWithinFrame("root", emailURL)
						navigateFrame("root", "", "next", afterEmailEntry)
						navigateFrame("root", "", "verification", "https://auth.openai.com/email-verification")
						navigateFrame("root", "", "password", passwordURL)
						pause("the-callback", "root", "correct-code")
						continue
					}
					respond(call, map[string]any{"result": map[string]any{"value": "submitted"}})
					navigateFrame("root", "", "password", passwordURL)
					navigateFrame("root", "", "password", passwordURL)
				case passwordURL:
					respond(call, map[string]any{"result": map[string]any{"value": "manual"}})
					navigateFrame("root", "", "password", passwordURL)
					navigateFrame("root", "", "consent", consentURL)
					responseReceived("root", "verification", "Document", flow.AuthURL, challenge)
					navigateFrame("root", "", "verification", flow.AuthURL)
					navigateWithinFrame("root", loginURL)
					navigateFrame("root", "", "authorization-reload", flow.AuthURL)
					responseReceived("root", "verification-reload", "Document", flow.AuthURL, challenge)
					navigateFrame("root", "", "verification-reload", flow.AuthURL)
					navigateFrame("root", "", "chooser", chooserURL)
					navigateFrame("root", "", "chooser", chooserURL)
				case chooserURL:
					navigateFrame("root", "", "foreign", "https://auth.openai.com.example.invalid/log-in")
					navigateFrame("root", "", "chooser-again", chooserURL)
					navigateWithinFrame("root", "https://auth.openai.com/sign-in-with-chatgpt/codex/consent")
					// The redirect can reach Fetch before the chooser script returns.
					pause("other", "subframe", "wrong-code")
				}
			case "Fetch.failRequest":
				if call.Params["requestId"] != "other" {
					t.Error("wrong request blocked")
				}
				respond(call, nil)
				pause("the-callback", "root", "correct-code")
			case "Fetch.fulfillRequest":
				if call.Params["requestId"] != "the-callback" || call.Params["responseCode"] != float64(http.StatusNoContent) {
					t.Error("callback was not consumed locally")
				}
				respond(call, nil)
			default:
				t.Errorf("unexpected CDP method %s", call.Method)
				return
			}
		}
	}))
	defer server.Close()
	addr := strings.TrimPrefix(server.URL, "http://")
	browser := mofaBrowser{address: addr, socket: "ws://" + addr + "/devtools/browser/test"}
	deadline := 5 * time.Second
	if timeoutPhase != "" {
		deadline = 250 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(context.Background(), deadline)
	defer cancel()
	var show func(context.Context) error
	var phases []string
	checkedTarget, activatedOnRequest := false, false
	code, state, err := browser.waitMofaOAuth(ctx, flow, email, "", "", func(activate func(context.Context) error) {
		show = activate
	}, func(phase string) {
		phases = append(phases, phase)
		switch {
		case phase == mofaOAuthLoggingInPhase && showOnVerification && !checkedTarget:
			checkedTarget = true
			if show == nil {
				t.Error("the activation callback was not supplied when opening the tab")
				return
			}
			if err := show(ctx); !errors.Is(err, errMofaOAuthClosed) || len(activated) != 0 {
				t.Errorf("automatic login took focus or an unrelated target was activated: %v", err)
			}
		case phase == mofaOAuthVerificationRequiredPhase && showOnVerification && !activatedOnRequest:
			if show == nil {
				t.Error("the activation callback was not available during verification")
				return
			}
			activatedOnRequest = true
			requestedActivation <- struct{}{}
			if err := show(ctx); err != nil {
				t.Errorf("could not activate the owned tab on request: %v", err)
			}
		}
	})
	if activatedOnRequest != showOnVerification || (len(activated) == 1) != showOnVerification {
		t.Fatalf("authorization tab was activated %d times, explicit request wanted: %t", len(activated), showOnVerification)
	}
	if (len(closed) == 0) != showOnVerification {
		t.Fatalf("authorization tab received %d close requests, explicit request wanted: %t", len(closed), showOnVerification)
	}
	if timeoutPhase != "" {
		want := map[string]string{
			mofaOAuthEmailEnteredPhase:         "等待确认邮箱超时，请重新导入，在 OpenAI 授权页核对邮箱后点击 Continue（继续）。",
			mofaOAuthVerificationRequiredPhase: "等待 OpenAI 安全验证超时，请重新导入并在授权页完成验证",
			mofaOAuthWaitingPhase:              "等待 OpenAI 授权超时，请重新发起导入",
		}
		if len(phases) == 0 || phases[len(phases)-1] != timeoutPhase || err == nil || err.Error() != want[timeoutPhase] {
			t.Fatalf("deadline on %s reported phases %v and error %v", timeoutPhase, phases, err)
		}
		return
	}
	if err != nil || code != "correct-code" || state != flow.State {
		t.Fatalf("authorization callback was not verified: %v", err)
	}
	wantPhases := []string{
		"waiting_for_oauth", "logging_in", "login_required", "waiting_for_oauth",
		"verification_required", "waiting_for_oauth", "verification_required", "waiting_for_oauth",
	}
	if afterEmailEntry != "" {
		wantPhases = []string{"waiting_for_oauth", "logging_in", "email_entered"}
		if mofaOpenAIAuthURL(afterEmailEntry) == nil {
			wantPhases = append(wantPhases, "waiting_for_oauth")
		} else {
			wantPhases = append(wantPhases, "login_required")
		}
		wantPhases = append(wantPhases, "verification_required", "login_required")
	}
	if !slices.Equal(phases, wantPhases) {
		t.Fatalf("authorization phases = %v, want %v", phases, wantPhases)
	}
	if show == nil {
		t.Fatal("the activation callback was not supplied when opening the tab")
	}
	if !errors.Is(show(ctx), errMofaOAuthClosed) {
		t.Error("the completed authorization tab could still be activated")
	}
	if got := len(evaluated); got != len(expectedPages) {
		t.Fatalf("evaluated %d account pages, want %d", got, len(expectedPages))
	}
}

func TestMofaOAuthPreflightObservesOnlyTheCommittedLoginPage(t *testing.T) {
	for _, tc := range []struct {
		address string
		wantErr error
	}{
		{"https://auth.openai.com/log-in?fixture=1", errMofaBrowserLoginRequired},
		{"https://auth.openai.com/log-in/password", errMofaBrowserLoginRequired},
		{"https://chatgpt.com/auth/login", errMofaBrowserLoginRequired},
		{"https://chatgpt.com/auth/login/?next=%2Fsettings%2Faccount", errMofaBrowserLoginRequired},
		{"https://chatgpt.com/settings/account", nil},
		{"http://chatgpt.com/auth/login", nil},
		{"https://chatgpt.com.example.invalid/auth/login", nil},
		{"https://example.invalid@chatgpt.com/auth/login", nil},
		{"https://chatgpt.com:444/auth/login", nil},
		{"https://chatgpt.com/auth/log%69n", nil},
		{"https://chatgpt.com/auth/login/other", nil},
		{"http://auth.openai.com/log-in", nil},
		{"https://auth.openai.com.example.invalid/log-in", nil},
		{"https://example.invalid@auth.openai.com/log-in", nil},
		{"https://auth.openai.com:444/log-in", nil},
		{"https://auth.openai.com/%6cog-in", nil},
		{"https://auth.openai.com/log-in/other", nil},
	} {
		t.Run(tc.address, func(t *testing.T) {
			var methods []string
			result, err := evaluateMofaEmail(func(method string, params map[string]any) (map[string]any, error) {
				methods = append(methods, method)
				switch method {
				case "Page.getFrameTree":
					return map[string]any{"frameTree": map[string]any{
						"frame": map[string]any{"id": "root", "url": tc.address},
						"childFrames": []any{
							map[string]any{"frame": map[string]any{"id": "openai-login", "url": "https://auth.openai.com/log-in"}},
							map[string]any{"frame": map[string]any{"id": "chatgpt-login", "url": "https://chatgpt.com/auth/login"}},
						},
					}}, nil
				case "Page.createIsolatedWorld":
					if params["frameId"] != "root" {
						t.Error("preflight did not use the top-level frame")
					}
					return map[string]any{"executionContextId": float64(5)}, nil
				case "Runtime.evaluate":
					return map[string]any{"result": map[string]any{"value": map[string]any{"status": "fixture"}}}, nil
				default:
					t.Fatalf("unexpected preflight CDP method %s", method)
					return nil, errMofaBrowser
				}
			})
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("preflight returned %v, want %v", err, tc.wantErr)
			}
			if tc.wantErr != nil && !slices.Equal(methods, []string{"Page.getFrameTree"}) {
				t.Fatalf("login page was not handled before evaluation: %v", methods)
			}
			if tc.wantErr == nil && result["status"] != "fixture" {
				t.Fatal("preflight did not continue to evaluate the account page")
			}
		})
	}
}

func TestMofaOAuthAccountPagesNavigationGuards(t *testing.T) {
	const chooserURL = "https://auth.openai.com/choose-an-account"
	const loginURL = "https://auth.openai.com/log-in"
	for _, tc := range []struct {
		name      string
		addresses []string
		want      bool
	}{
		{"exact path", []string{chooserURL}, true},
		{"matching state", []string{chooserURL + "?state=fixture-state"}, true},
		{"unexpected state", []string{chooserURL + "?state=other"}, false},
		{"duplicate state", []string{chooserURL + "?state=fixture-state&state=other"}, false},
		{"login with matching state", []string{loginURL + "?state=fixture-state"}, true},
		{"password with wrong state", []string{loginURL + "/password?state=other"}, false},
		{"another authorization before login", []string{"https://auth.openai.com/oauth/authorize?state=other", loginURL}, false},
		{"consent", []string{"https://auth.openai.com/consent"}, false},
		{"partial path", []string{chooserURL + "/other"}, false},
		{"foreign origin before chooser", []string{"https://example.invalid/choose-an-account", chooserURL}, false},
		{"unsecured origin before chooser", []string{"http://auth.openai.com/choose-an-account", chooserURL}, false},
		{"foreign origin before login", []string{"https://auth.openai.com.example.invalid/log-in", loginURL}, false},
		{"auth tab navigated away", []string{"https://auth.openai.com/oauth/authorize", "about:blank", chooserURL}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pages := mofaOAuthAccountPages{frameID: "root", email: "verified@example.test", state: "fixture-state", observing: true}
			called := false
			for _, address := range tc.addresses {
				msg := mofaOAuthCDPEvent{Method: "Page.navigatedWithinDocument"}
				msg.Params.FrameID, msg.Params.URL = "root", address
				if _, err := pages.handle(msg, false, func(method string, _ map[string]any) (int, error) {
					called = true
					return 1, nil
				}); err != nil {
					t.Fatal(err)
				}
			}
			if called != tc.want {
				t.Fatalf("account page observed = %t, want %t", called, tc.want)
			}
		})
	}
}

func TestMofaOAuthChooserDiscardsWorldAfterReload(t *testing.T) {
	pages := mofaOAuthAccountPages{frameID: "root", email: "verified@example.test", state: "fixture-state", observing: true}
	sent := []string{}
	send := func(method string, _ map[string]any) (int, error) {
		sent = append(sent, method)
		return len(sent), nil
	}
	msg := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	msg.Params.Frame.ID = "root"
	msg.Params.Frame.URL = "https://auth.openai.com/choose-an-account"
	msg.Params.Frame.LoaderID = "first-document"
	if _, err := pages.handle(msg, false, send); err != nil {
		t.Fatal(err)
	}
	msg.Params.Frame.LoaderID = "reloaded-document"
	if _, err := pages.handle(msg, false, send); err != nil {
		t.Fatal(err)
	}
	response := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 1, Result: map[string]any{"executionContextId": float64(9)}}}
	if _, err := pages.handle(response, false, send); err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || sent[0] != "Page.createIsolatedWorld" {
		t.Fatalf("stale observation ran after reloading: %v", sent)
	}
}

func TestMofaOAuthIgnoresLateLoginHandoffAfterNavigation(t *testing.T) {
	pages := mofaOAuthAccountPages{frameID: "root", email: "verified@example.test", state: "fixture-state", observing: true}
	var sent []string
	send := func(method string, _ map[string]any) (int, error) {
		sent = append(sent, method)
		return len(sent), nil
	}
	navigation := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	navigation.Params.Frame.ID = "root"
	navigation.Params.Frame.LoaderID = "login"
	navigation.Params.Frame.URL = "https://auth.openai.com/log-in"
	if _, err := pages.handle(navigation, false, send); err != nil {
		t.Fatal(err)
	}
	world := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 1, Result: map[string]any{"executionContextId": float64(10)}}}
	if _, err := pages.handle(world, false, send); err != nil {
		t.Fatal(err)
	}
	navigation.Params.Frame.LoaderID = "consent"
	navigation.Params.Frame.URL = "https://auth.openai.com/consent"
	if _, err := pages.handle(navigation, false, send); err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"manual", "email_ready"} {
		lateResult := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 2, Result: map[string]any{"result": map[string]any{"value": value}}}}
		phase, err := pages.handle(lateResult, false, send)
		if err != nil || phase != "" || !slices.Equal(sent, []string{"Page.createIsolatedWorld", "Runtime.evaluate"}) {
			t.Fatalf("late %q result after leaving the form: phase = %q, commands = %v, error = %v", value, phase, sent, err)
		}
	}
}

func TestMofaOAuthEmailReadyOnPasswordPageCannotReportEmailEntered(t *testing.T) {
	pages := mofaOAuthAccountPages{observing: true, path: "/log-in/password", phase: mofaOAuthLoggingInPhase, evaluation: 2}
	result := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 2, Result: map[string]any{"result": map[string]any{"value": "email_ready"}}}}
	phase, err := pages.handle(result, false, nil)
	if err != nil || phase != mofaOAuthLoginRequiredPhase || pages.manualLogin {
		t.Fatalf("unexpected email result on password form: phase=%q, manual=%v, err=%v", phase, pages.manualLogin, err)
	}
}

func TestMofaOAuthPasswordPageInjectsStoredSecretAfterEmailHandoff(t *testing.T) {
	pages := mofaOAuthAccountPages{
		frameID: "root", email: "chatgpt@example.test", password: "stored-pass",
		state: "fixture-state", observing: true, manualLogin: true,
	}
	var methods []string
	var expression string
	send := func(method string, params map[string]any) (int, error) {
		methods = append(methods, method)
		if method == "Runtime.evaluate" {
			expression, _ = params["expression"].(string)
		}
		return len(methods), nil
	}
	navigation := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	navigation.Params.Frame.ID = "root"
	navigation.Params.Frame.LoaderID = "password"
	navigation.Params.Frame.URL = "https://auth.openai.com/log-in/password?state=fixture-state"
	phase, err := pages.handle(navigation, false, send)
	if err != nil || phase != mofaOAuthLoggingInPhase {
		t.Fatalf("password page phase = %q, err = %v", phase, err)
	}
	world := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 1, Result: map[string]any{"executionContextId": float64(11)}}}
	if _, err := pages.handle(world, false, send); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(methods, []string{"Page.createIsolatedWorld", "Runtime.evaluate"}) {
		t.Fatalf("password page commands = %v", methods)
	}
	if !strings.Contains(expression, `"chatgpt@example.test"`) || !strings.Contains(expression, `"stored-pass"`) {
		t.Fatalf("login script arguments = %s", expression)
	}
}

func TestMofaOAuthPasswordPageWithoutSecretStaysManualAfterEmailHandoff(t *testing.T) {
	pages := mofaOAuthAccountPages{
		frameID: "root", email: "chatgpt@example.test", state: "fixture-state",
		observing: true, manualLogin: true,
	}
	called := false
	navigation := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	navigation.Params.Frame.ID = "root"
	navigation.Params.Frame.LoaderID = "password"
	navigation.Params.Frame.URL = "https://auth.openai.com/log-in/password?state=fixture-state"
	phase, err := pages.handle(navigation, false, func(string, map[string]any) (int, error) {
		called = true
		return 1, nil
	})
	if err != nil || phase != mofaOAuthLoginRequiredPhase || called {
		t.Fatalf("password page without a stored secret: phase=%q, injected=%v, err=%v", phase, called, err)
	}
}

func TestMofaOAuthAccountPagesClickPlatformLoginWithoutPassword(t *testing.T) {
	pages := mofaOAuthAccountPages{
		frameID: "root", email: "laberhuard8332@outlook.com", password: "stored-pass",
		totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", observing: true,
	}
	var methods []string
	var expression string
	send := func(method string, params map[string]any) (int, error) {
		methods = append(methods, method)
		if method == "Runtime.evaluate" {
			expression, _ = params["expression"].(string)
		}
		return len(methods), nil
	}
	navigation := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	navigation.Params.Frame.ID = "root"
	navigation.Params.Frame.LoaderID = "platform-login"
	navigation.Params.Frame.URL = "https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview"
	phase, err := pages.handle(navigation, false, send)
	if err != nil || phase != mofaOAuthLoggingInPhase {
		t.Fatalf("platform login phase = %q, err = %v", phase, err)
	}
	world := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 1, Result: map[string]any{"executionContextId": float64(15)}}}
	if _, err := pages.handle(world, false, send); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(methods, []string{"Page.createIsolatedWorld", "Runtime.evaluate"}) {
		t.Fatalf("platform login commands = %v", methods)
	}
	if !strings.Contains(expression, `"laberhuard8332@outlook.com"`) || !strings.Contains(expression, `"stored-pass"`) ||
		strings.Contains(expression, "GEZDGNBVGY3TQOJQ") {
		t.Fatalf("platform login script arguments = %s", expression)
	}
}

func TestMofaOAuthAccountPagesFillsEmailInAuthIFrame(t *testing.T) {
	pages := mofaOAuthAccountPages{
		frameID: "root", email: "neolesneski230@outlook.com", password: "stored-pass", observing: true,
	}
	var frames []string
	send := func(method string, params map[string]any) (int, error) {
		if method == "Page.createIsolatedWorld" {
			frame, _ := params["frameId"].(string)
			frames = append(frames, frame)
		}
		return len(frames), nil
	}
	main := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	main.Params.Frame.ID = "root"
	main.Params.Frame.LoaderID = "platform-login"
	main.Params.Frame.URL = "https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview"
	if _, err := pages.handle(main, false, send); err != nil {
		t.Fatal(err)
	}
	child := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	child.Params.Frame.ID = "auth-iframe"
	child.Params.Frame.ParentID = "root"
	child.Params.Frame.LoaderID = "auth-login"
	child.Params.Frame.URL = "https://auth.openai.com/log-in?client_id=platform"
	phase, err := pages.handle(child, false, send)
	if err != nil || phase != mofaOAuthLoggingInPhase {
		t.Fatalf("auth iframe phase = %q, err = %v", phase, err)
	}
	if !slices.Equal(frames, []string{"root", "auth-iframe"}) {
		t.Fatalf("isolated worlds = %v, want the platform page then its auth iframe", frames)
	}
}

func TestMofaOAuthAccountPagesAcceptPlatformLoginState(t *testing.T) {
	pages := mofaOAuthAccountPages{frameID: "root", email: "verified@example.test", password: "stored-pass", observing: true}
	called := false
	navigation := mofaOAuthCDPEvent{Method: "Page.navigatedWithinDocument"}
	navigation.Params.FrameID = "root"
	navigation.Params.URL = "https://auth.openai.com/log-in/password?state=platform-oauth"
	if _, err := pages.handle(navigation, false, func(string, map[string]any) (int, error) {
		called = true
		return 1, nil
	}); err != nil || !called {
		t.Fatalf("platform password form was ignored: called=%v err=%v", called, err)
	}
}

func TestMofaOAuthAccountPagesKeepWatchingAfterPlatformPage(t *testing.T) {
	pages := mofaOAuthAccountPages{frameID: "root", email: "verified@example.test", password: "stored-pass", observing: true}
	var methods []string
	send := func(method string, _ map[string]any) (int, error) {
		methods = append(methods, method)
		return len(methods), nil
	}
	for _, address := range []string{
		mofaPlatformBillingURL,
		"https://auth.openai.com/log-in?state=platform-oauth",
	} {
		navigation := mofaOAuthCDPEvent{Method: "Page.navigatedWithinDocument"}
		navigation.Params.FrameID = "root"
		navigation.Params.URL = address
		if _, err := pages.handle(navigation, false, send); err != nil {
			t.Fatal(err)
		}
	}
	if !pages.observing || pages.path != "/log-in" || !slices.Equal(methods, []string{"Page.createIsolatedWorld"}) {
		t.Fatalf("stopped watching after the billing page: observing=%v path=%q methods=%v", pages.observing, pages.path, methods)
	}
}

func TestMofaOAuthMFAChallengeEvaluatesStoredSecret(t *testing.T) {
	pages := mofaOAuthAccountPages{
		frameID: "root", email: "chatgpt@example.test", totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
		state: "fixture-state", observing: true,
	}
	var expression string
	send := func(method string, params map[string]any) (int, error) {
		if method == "Runtime.evaluate" {
			expression, _ = params["expression"].(string)
		}
		return 1, nil
	}
	navigation := mofaOAuthCDPEvent{Method: "Page.frameNavigated"}
	navigation.Params.Frame.ID = "root"
	navigation.Params.Frame.LoaderID = "mfa"
	navigation.Params.Frame.URL = "https://auth.openai.com/mfa-challenge/6b031a194e6481918028856726f7ce48?state=fixture-state"
	phase, err := pages.handle(navigation, false, send)
	if err != nil || phase != mofaOAuthLoggingInPhase {
		t.Fatalf("MFA page phase = %q, err = %v", phase, err)
	}
	world := mofaOAuthCDPEvent{cdpResponse: cdpResponse{Id: 1, Result: map[string]any{"executionContextId": float64(12)}}}
	if _, err := pages.handle(world, false, send); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(expression, `"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"`) {
		t.Fatalf("TOTP script arguments = %s", expression)
	}
}
