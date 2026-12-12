package backend

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestMofaOAuthRestartsExpiredChooserOnce(t *testing.T) {
	const chooser = "https://auth.openai.com/choose-an-account"
	const oldTab, newTab = "11111111111111111111111111111111", "22222222222222222222222222222222"
	oldURL := strings.Replace(mofaWriteAuthURL(), "fixture-state", "expired-state", 1)
	for _, test := range []struct {
		name, callbackState string
		wantErr             error
	}{
		{"fresh authorization completes", "fixture-state", nil},
		{"stale callback rejected", "expired-state", errMofaOAuthCallback},
		{"second expiration ends import", "", errMofaOAuthSessionEnded},
		{"cancellation prevents restart", "", context.Canceled},
	} {
		t.Run(test.name, func(t *testing.T) {
			app := newKeyPouchSettingsTestApp(t)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			job := &mofaImportJob{ctx: ctx}
			old := mofaWriteLinkStep(t, nil)
			old.data = map[string]string{"auth_url": oldURL, "session_id": "expired-session"}
			steps := []mofaWriteStep{old}
			wantPhases := []string{mofaOAuthWaitingPhase}
			if test.wantErr != context.Canceled {
				wantPhases = append(wantPhases, mofaOAuthRetryingPhase, mofaOAuthWaitingPhase)
				if test.wantErr == nil {
					steps = append(steps, mofaWriteCreateSteps(t)...)
					wantPhases = append(wantPhases, "saving")
				} else {
					steps = append(steps, mofaWriteLinkStep(t, nil))
				}
			}
			client := mofaWriteFixture(t, steps...)
			var opened, closed atomic.Int32
			debug := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var upgrader websocket.Upgrader
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				write := func(msg any) {
					if err := conn.WriteJSON(msg); err != nil {
						t.Error(err)
					}
				}
				event := func(method string, params map[string]any) {
					write(map[string]any{"method": method, "params": params})
				}
				for {
					var call cdpMessage
					if conn.ReadJSON(&call) != nil {
						return
					}
					result := map[string]any{}
					switch call.Method {
					case "Target.createTarget":
						tab := oldTab
						if opened.Add(1) > 1 {
							if closed.Load() != 1 || opened.Load() != 2 {
								t.Error("overlapping or excessive authorizations")
							}
							tab = newTab
						}
						result["targetId"] = tab
					case "Target.closeTarget":
						if (closed.Add(1) == 1 && call.Params["targetId"] != oldTab) || (closed.Load() == 2 && call.Params["targetId"] != newTab) {
							t.Error("closed an unrelated tab")
						}
					case "Page.getFrameTree":
						result["frameTree"] = map[string]any{"frame": map[string]string{"id": "root"}}
					case "Page.enable", "Network.enable", "Fetch.enable", "Fetch.fulfillRequest":
					case "Page.navigate":
						fresh := r.URL.Path == "/devtools/page/"+newTab
						wantURL := oldURL
						if fresh {
							wantURL = mofaWriteAuthURL()
						}
						if call.Params["url"] != wantURL {
							t.Error("wrong authorization link")
						}
						write(cdpResponse{Id: call.Id})
						event("Page.frameNavigated", map[string]any{"frame": map[string]string{"id": "root", "loaderId": "loader", "url": wantURL}})
						event("Page.navigatedWithinDocument", map[string]any{"frameId": "root", "url": chooser})
						if fresh && test.callbackState != "" {
							event("Fetch.requestPaused", map[string]any{
								"frameId": "root", "requestId": "callback", "resourceType": "Document",
								"request": map[string]string{"method": "GET", "url": mofaOAuthRedirectURI + "?code=fixture-code&state=" + test.callbackState},
							})
						}
						continue
					case "Page.createIsolatedWorld":
						if r.URL.Path != "/devtools/page/"+oldTab {
							t.Error("the new page should leave account selection to the user")
						}
						result["executionContextId"] = 31
					case "Runtime.evaluate":
						if call.Params["contextId"] == float64(31) {
							// The original selection submitted via JavaScript and the URL stayed the same.
							event("Network.requestWillBeSent", map[string]any{"frameId": "root", "type": "Fetch", "request": map[string]string{"method": "POST"}})
							result["result"] = map[string]any{"value": true}
						} else {
							result["result"] = map[string]any{"value": "session_ended"}
						}
					default:
						t.Errorf("unexpected browser command %q", call.Method)
						return
					}
					write(cdpResponse{Id: call.Id, Result: result})
				}
			}))
			defer debug.Close()
			addr := strings.TrimPrefix(debug.URL, "http://")
			browser := mofaBrowser{address: addr, socket: "ws://" + addr + "/devtools/browser/test"}
			check := func() error {
				if test.wantErr == context.Canceled && closed.Load() == 1 {
					cancel()
				}
				return ctx.Err()
			}
			var phases []string
			progress := func(phase string) {
				phases = append(phases, phase)
				if (phase == mofaOAuthWaitingPhase) != (job.showAuthorization != nil) {
					t.Error("tab focus action not scoped to the current authorization")
				}
			}
			target := mofaStockResult{Action: "creation_required", GroupID: mofaWriteGroupID}
			result, err := app.runMofaOAuth(job, client, browser, "fixture", mofaStockFixtureEmail, target, check, progress)
			if !errors.Is(err, test.wantErr) || (err == nil && result.Action != "imported") {
				t.Fatalf("result = %q, error = %v, want %v", result.Action, err, test.wantErr)
			}
			if !slices.Equal(phases, wantPhases) || opened.Load() != closed.Load() || job.showAuthorization != nil {
				t.Fatalf("phases=%v, tabs opened=%d closed=%d", phases, opened.Load(), closed.Load())
			}
		})
	}
}
