package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestMofaOAuthChooserProbeIsReadOnlyAndDocumentScoped(t *testing.T) {
	const chooser = "https://auth.openai.com/choose-an-account"
	const initial = "https://auth.openai.com/oauth/authorize?state=current"
	for _, test := range []struct {
		address string
		probe   bool
	}{
		{chooser, true},
		{chooser + "?state=current", true},
		{chooser + "?state=old", false},
		{chooser + "?state=current&state=old", false},
		{chooser + "?code=fixture", false},
		{chooser + "?error=access_denied", false},
		{chooser + "#fragment", false},
		{initial, false},
		{"https://auth.openai.com/log-in/password", false},
		{"https://auth.openai.com.example.invalid/choose-an-account", false},
	} {
		t.Run(test.address, func(t *testing.T) {
			r := mofaOAuthRecovery{
				frameID: "root", state: "current", initialURL: initial, address: test.address, loader: "first",
				requestURL: test.address, requestLoader: "first", requestGET: true, transient: true,
			}
			send := func(method string, params map[string]any) (int, error) {
				expression, _ := params["expression"].(string)
				if method != "Runtime.evaluate" || !strings.HasSuffix(expression, ",false,true,false])") {
					t.Fatal("fast probe attempted an action or allowed a reload")
				}
				return 7, nil
			}
			if _, started, err := r.inspect(send, false); err != nil || started || (r.probe != 0) != test.probe {
				t.Fatalf("unexpected fast probe: id=%d, started=%t, err=%v", r.probe, started, err)
			}
			if !test.probe {
				return
			}
			var msg mofaOAuthCDPEvent
			msg.Method = "Page.frameNavigated"
			msg.Params.Frame.ID, msg.Params.Frame.LoaderID, msg.Params.Frame.URL = "root", "next", test.address
			r.observe(msg)
			if r.probe != 0 {
				t.Fatal("a late probe reply could affect a different document at the same URL")
			}
			r.requestLoader, r.attempts = "next", mofaOAuthRetryLimit
			if _, started, err := r.inspect(send, true); err != nil || started || r.probe == 0 || r.allowReload {
				t.Fatal("exhausting network retries should leave only error detection enabled")
			}
		})
	}
}

func TestMofaOAuthRetriesOnlyStalledOwnedDocuments(t *testing.T) {
	const target = "11223344556677889900112233445566"
	const root = "oauth-root"
	const loader = "oauth-loader"
	const callbackID = "oauth-callback"
	const passwordURL = "https://auth.openai.com/log-in/password?state=fixture-state"
	const chooserURL = "https://auth.openai.com/choose-an-account"
	const accountEmail = "account@example.test"
	const accountPassword = "fixture password"
	const retryDelay = 25 * time.Millisecond
	flow := mofaStockOAuth{AuthURL: "https://auth.openai.com/oauth/authorize?state=fixture-state", State: "fixture-state"}
	for _, scenario := range []struct {
		name, method, address, retry                 string
		committed, probe, challenge, callbackOnProbe bool
		passwordTimeout, persistent, sessionEnded    bool
	}{
		{name: "initial GET stalls before commit", method: http.MethodGet, retry: "Page.navigate"},
		{name: "initial GET stops retrying after two attempts", method: http.MethodGet, retry: "Page.navigate", persistent: true},
		{name: "committed GET is stalled", method: http.MethodGet, committed: true, probe: true, retry: "Page.reload"},
		{name: "password timeout clicks Try again and re-arms the new login page", method: http.MethodGet, address: passwordURL, committed: true, passwordTimeout: true},
		{name: "expired chooser after redirect", method: http.MethodGet, address: chooserURL, committed: true, sessionEnded: true},
		{name: "expired chooser after form submit", method: http.MethodPost, address: chooserURL, committed: true, sessionEnded: true},
		{name: "chooser callback before expiration reply", method: http.MethodGet, address: chooserURL, committed: true, sessionEnded: true, callbackOnProbe: true},
		{name: "normal chooser left open", method: http.MethodGet, address: chooserURL, committed: true},
		{name: "challenge on chooser", method: http.MethodGet, address: chooserURL, committed: true, challenge: true, probe: true},
		{name: "committed GET is already working", method: http.MethodGet, committed: true},
		{name: "callback takes precedence over the recovery probe", method: http.MethodGet, committed: true, probe: true, callbackOnProbe: true},
		{name: "committed POST must not be replayed", method: http.MethodPost, committed: true, probe: true},
		{name: "foreign navigation", method: http.MethodGet, address: "https://identity.example.test/authorize", committed: true, probe: true},
		{name: "manual verification", method: http.MethodGet, address: "https://auth.openai.com/email-verification", committed: true, probe: true},
		{name: "Cloudflare challenge", method: http.MethodGet, committed: true, probe: true, challenge: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			address := flow.AuthURL
			if scenario.address != "" {
				address = scenario.address
			}
			methods := make(chan string, 64)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upgrader := websocket.Upgrader{}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
				write := func(value any) {
					if err := conn.WriteJSON(value); err != nil {
						t.Error(err)
					}
				}
				event := func(method string, params map[string]any) {
					write(map[string]any{"method": method, "params": params})
				}
				callback := func() {
					event("Fetch.requestPaused", map[string]any{
						"requestId": callbackID, "frameId": root, "resourceType": "Document",
						"request": map[string]any{"method": http.MethodGet, "url": mofaOAuthRedirectURI + "?code=fixture-code&state=" + flow.State},
					})
				}
				commit := func(id string) {
					event("Page.frameNavigated", map[string]any{
						"frame": map[string]any{"id": root, "loaderId": id, "url": address},
					})
				}
				request := func(id string) {
					event("Network.requestWillBeSent", map[string]any{
						"requestId": id, "frameId": root, "loaderId": id, "type": "Document",
						"request": map[string]any{"method": scenario.method, "url": address},
					})
				}
				navigated := false
				passwordEvaluations := 0
				for {
					var call cdpMessage
					if conn.ReadJSON(&call) != nil {
						return
					}
					respond := func(result map[string]any) {
						write(cdpResponse{Id: call.Id, Result: result})
					}
					switch call.Method {
					case "Target.createTarget":
						if call.Params["background"] != true {
							t.Error("authorization target took focus on creation")
						}
						respond(map[string]any{"targetId": target})
					case "Target.getTargetInfo":
						respond(map[string]any{"targetInfo": map[string]any{"targetId": target, "type": "page"}})
					case "Target.activateTarget", "Target.closeTarget":
						if call.Params["targetId"] != target {
							t.Error("CDP command used an unrelated target")
						}
						respond(nil)
					case "Page.getFrameTree":
						respond(map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": root}}})
					case "Page.enable", "Network.enable", "Fetch.enable":
						respond(nil)
					case "Page.createIsolatedWorld":
						if !scenario.passwordTimeout || call.Params["frameId"] != root || call.Params["worldName"] != "ant-mofa-oauth-login" {
							t.Error("login script requested an unexpected isolated world")
						}
						respond(map[string]any{"executionContextId": 31 + passwordEvaluations})
					case "Page.navigate":
						methods <- call.Method
						if call.Params["url"] != flow.AuthURL {
							t.Error("authorization did not preserve the original URL and state")
						}
						if navigated {
							retriedLoader := "retry-loader-" + strconv.Itoa(call.Id)
							respond(map[string]any{"frameId": root, "loaderId": retriedLoader})
							if scenario.persistent {
								request(retriedLoader)
							} else {
								callback()
							}
							continue
						}
						navigated = true
						respond(map[string]any{"frameId": root, "loaderId": loader})
						request(loader)
						if scenario.challenge {
							event("Network.responseReceived", map[string]any{
								"requestId": loader, "frameId": root, "loaderId": loader, "type": "Document",
								"response": map[string]any{"url": address, "status": http.StatusForbidden, "headers": map[string]any{"Cf-Mitigated": "challenge"}},
							})
						}
						if scenario.committed {
							commit(loader)
						}
					case "Runtime.evaluate":
						expression, _ := call.Params["expression"].(string)
						if scenario.passwordTimeout && strings.HasPrefix(expression, "("+mofaOAuthLoginScript+")(") {
							passwordEvaluations++
							methods <- "password evaluation"
							args, _ := json.Marshal([]string{passwordURL, accountEmail, accountPassword})
							if !strings.HasSuffix(expression, string(args)+")") || call.Params["contextId"] != float64(30+passwordEvaluations) {
								t.Error("isolated password evaluation used the wrong page or account")
							}
							if passwordEvaluations == 1 {
								respond(map[string]any{"result": map[string]any{"value": "manual"}})
							} else {
								respond(map[string]any{"result": map[string]any{"value": "submitted"}})
								callback()
							}
							continue
						}
						methods <- call.Method
						if !strings.HasPrefix(expression, "("+strings.TrimSpace(mofaOAuthRetryScript)+")(") {
							t.Error("unexpected script evaluated in the recovery fixture")
						}
						if scenario.passwordTimeout {
							if strings.HasSuffix(expression, ",true])") {
								methods <- "password retry click"
								respond(map[string]any{"result": map[string]any{"value": "retry_password"}})
								request("new-password-loader")
								commit("new-password-loader")
							} else {
								respond(map[string]any{"result": map[string]any{"value": "retry_password"}})
							}
							continue
						}
						if scenario.callbackOnProbe {
							callback()
						}
						if scenario.sessionEnded {
							respond(map[string]any{"result": map[string]any{"value": "session_ended"}})
							continue
						}
						respond(map[string]any{"result": map[string]any{"value": scenario.probe}})
					case "Page.reload":
						methods <- call.Method
						if call.Params["loaderId"] != loader {
							t.Error("reload was not pinned to the observed document")
						}
						respond(nil)
						callback()
					case "Fetch.fulfillRequest":
						methods <- call.Method
						if call.Params["requestId"] != callbackID || call.Params["responseCode"] != float64(http.StatusNoContent) {
							t.Error("authorization callback was not consumed locally")
						}
						respond(nil)
					default:
						t.Errorf("unexpected CDP command %q", call.Method)
						return
					}
				}
			}))
			defer server.Close()
			addr := strings.TrimPrefix(server.URL, "http://")
			browser := mofaBrowser{address: addr, socket: "ws://" + addr + "/devtools/browser/fixture"}
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			var phases []string
			var email, password string
			if scenario.passwordTimeout {
				email, password = accountEmail, accountPassword
			}
			code, state, err := browser.waitMofaOAuthWithRetry(ctx, flow, email, password, "", nil, func(phase string) {
				phases = append(phases, phase)
			}, retryDelay)
			counts := make(map[string]int)
			for len(methods) != 0 {
				counts[<-methods]++
			}
			wantNavigate, wantReload, wantRetry := 1, 0, 0
			switch scenario.retry {
			case "Page.navigate":
				wantNavigate, wantRetry = 2, 1
			case "Page.reload":
				wantReload, wantRetry = 1, 1
			}
			if scenario.persistent {
				wantNavigate, wantRetry = 3, 2
			}
			if scenario.passwordTimeout {
				wantRetry = 1
				if counts["password retry click"] != 1 || counts["password evaluation"] != 2 {
					t.Fatalf("password recovery needs one guarded click and two distinct login evaluations, got %v", counts)
				}
			}
			if counts["Page.navigate"] != wantNavigate || counts["Page.reload"] != wantReload {
				t.Fatalf("navigation commands = %v, want navigate=%d reload=%d", counts, wantNavigate, wantReload)
			}
			retryPhases := 0
			for _, phase := range phases {
				if phase == mofaOAuthRetryingPhase {
					retryPhases++
				}
			}
			if retryPhases != wantRetry {
				t.Fatalf("recovery phases = %v, want %d retry messages", phases, wantRetry)
			}
			if scenario.committed && !scenario.probe && counts["Runtime.evaluate"] == 0 {
				t.Error("the committed waiting page was never inspected")
			}
			if scenario.challenge && counts["Runtime.evaluate"] != 0 {
				t.Error("challenge page was inspected")
			}
			if scenario.sessionEnded && !scenario.callbackOnProbe {
				if !errors.Is(err, errMofaOAuthSessionEnded) || counts["Runtime.evaluate"] != 1 || code != "" || state != "" {
					t.Fatalf("expired chooser returned data, retried or kept waiting: commands=%v, error=%v", counts, err)
				}
				return
			}
			if scenario.callbackOnProbe || wantRetry > 0 && !scenario.persistent {
				if err != nil || code != "fixture-code" || state != flow.State || counts["Fetch.fulfillRequest"] != 1 {
					t.Fatalf("retried flow did not complete its original callback: commands=%v, error=%v", counts, err)
				}
			} else if err == nil || code != "" || state != "" {
				t.Fatal("non-retry scenario unexpectedly completed authorization")
			}
		})
	}
}
