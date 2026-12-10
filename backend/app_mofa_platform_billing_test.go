package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestMofaPlatformBillingPage(t *testing.T) {
	for _, tc := range []struct {
		address string
		want    bool
	}{
		{mofaPlatformBillingURL, true},
		{"https://platform.openai.com/settings/organization/billing", true},
		{"https://platform.openai.com/settings/organization/billing/overview?tab=credits", true},
		{"https://platform.openai.com/api-keys", false},
		{"https://platform.openai.com.example.invalid/settings/organization/billing/overview", false},
		{"http://platform.openai.com/settings/organization/billing/overview", false},
		{"https://user@platform.openai.com/settings/organization/billing/overview", false},
		{"https://auth.openai.com/log-in", false},
		{"https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview", false},
	} {
		if got := mofaPlatformBillingPage(tc.address); got != tc.want {
			t.Errorf("mofaPlatformBillingPage(%q) = %t, want %t", tc.address, got, tc.want)
		}
	}
}

func TestMofaPlatformLoginURL(t *testing.T) {
	for _, tc := range []struct {
		address string
		want    bool
	}{
		{"https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview", true},
		{"https://platform.openai.com/login/", true},
		{"https://platform.openai.com/login", true},
		{mofaPlatformBillingURL, false},
		{"https://auth.openai.com/login", false},
		{"https://platform.openai.com/log-in", false},
		{"https://user@platform.openai.com/login", false},
	} {
		if got := mofaPlatformLoginURL(tc.address) != nil; got != tc.want {
			t.Errorf("mofaPlatformLoginURL(%q) = %t, want %t", tc.address, got, tc.want)
		}
	}
}

func TestMofaPlatformBillingClicksExistingSession(t *testing.T) {
	const targetID = "00112233445566778899aabbccddeeff"
	const email = "laberhuard8332@outlook.com"
	loginURL := "https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview"
	evaluated := make(chan string, 1)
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
		navigateFrame := func(loader, address string) {
			if err := conn.WriteJSON(map[string]any{"method": "Page.frameNavigated", "params": map[string]any{
				"frame": map[string]any{"id": "root", "parentId": "", "loaderId": loader, "url": address},
			}}); err != nil {
				t.Error(err)
			}
		}
		for {
			var call cdpMessage
			if conn.ReadJSON(&call) != nil {
				return
			}
			switch call.Method {
			case "Target.createTarget":
				respond(call, map[string]any{"targetId": targetID})
			case "Target.getTargetInfo":
				respond(call, map[string]any{"targetInfo": map[string]any{"targetId": targetID, "type": "page"}})
			case "Target.activateTarget":
				respond(call, nil)
			case "Page.getFrameTree":
				respond(call, map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": "root"}}})
			case "Page.enable", "Network.enable":
				respond(call, nil)
			case "Page.navigate":
				respond(call, nil)
				navigateFrame("login", loginURL)
			case "Page.createIsolatedWorld":
				if call.Params["worldName"] != "ant-mofa-platform-login" {
					t.Errorf("world = %v, want the platform session login script", call.Params["worldName"])
				}
				respond(call, map[string]any{"executionContextId": 42})
			case "Runtime.evaluate":
				expression, _ := call.Params["expression"].(string)
				if !strings.Contains(expression, `"`+email+`"`) || !strings.Contains(expression, `"stored-pass"`) ||
					strings.Contains(expression, "GEZDGNBVGY3TQOJQ") {
					t.Errorf("platform session script arguments = %s", expression)
				}
				evaluated <- expression
				respond(call, map[string]any{"result": map[string]any{"value": "submitted"}})
				navigateFrame("billing", mofaPlatformBillingURL)
			case "Target.closeTarget":
				t.Error("billing tab was closed after clicking the signed-in account")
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
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	status, err := browser.openMofaPlatformBilling(ctx, email, "stored-pass", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", nil, nil)
	if err != nil || status != mofaPlatformBillingOpened {
		t.Fatalf("billing status = %q, err = %v", status, err)
	}
	if len(evaluated) != 1 {
		t.Fatal("the signed-in platform account was not clicked")
	}
}

func TestMofaPlatformBillingClicksSessionAfterBillingRedirect(t *testing.T) {
	const targetID = "ffeeddccbbaa99887766554433221100"
	const email = "rassmussenmalett26@outlook.com"
	loginURL := "https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview"
	evaluated := make(chan string, 1)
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
		navigateFrame := func(loader, address string) {
			if err := conn.WriteJSON(map[string]any{"method": "Page.frameNavigated", "params": map[string]any{
				"frame": map[string]any{"id": "root", "parentId": "", "loaderId": loader, "url": address},
			}}); err != nil {
				t.Error(err)
			}
		}
		for {
			var call cdpMessage
			if conn.ReadJSON(&call) != nil {
				return
			}
			switch call.Method {
			case "Target.createTarget":
				respond(call, map[string]any{"targetId": targetID})
			case "Target.getTargetInfo":
				respond(call, map[string]any{"targetInfo": map[string]any{"targetId": targetID, "type": "page"}})
			case "Target.activateTarget":
				respond(call, nil)
			case "Page.getFrameTree":
				respond(call, map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": "root"}}})
			case "Page.enable", "Network.enable":
				respond(call, nil)
			case "Page.navigate":
				if call.Params["url"] != mofaPlatformBillingURL {
					t.Errorf("navigated to %v, want the billing overview", call.Params["url"])
				}
				respond(call, nil)
				navigateFrame("billing", mofaPlatformBillingURL)
				navigateFrame("login", loginURL)
			case "Page.createIsolatedWorld":
				if call.Params["worldName"] != "ant-mofa-platform-login" {
					t.Errorf("world = %v, want the platform session login script", call.Params["worldName"])
				}
				respond(call, map[string]any{"executionContextId": 43})
			case "Runtime.evaluate":
				expression, _ := call.Params["expression"].(string)
				if !strings.Contains(expression, `"`+email+`"`) {
					t.Errorf("platform session script arguments = %s", expression)
				}
				evaluated <- expression
				respond(call, map[string]any{"result": map[string]any{"value": "submitted"}})
				navigateFrame("billing-ready", mofaPlatformBillingURL)
			case "Target.closeTarget":
				t.Error("billing tab was closed after clicking the signed-in account")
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
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	status, err := browser.openMofaPlatformBilling(ctx, email, "", "", nil, nil)
	if err != nil || status != mofaPlatformBillingOpened {
		t.Fatalf("billing status = %q, err = %v", status, err)
	}
	if len(evaluated) != 1 {
		t.Fatal("the signed-in platform account was not clicked after the billing URL redirected to login")
	}
}

func TestMofaPlatformBillingClicksSessionAfterDelayedBillingRedirect(t *testing.T) {
	const targetID = "11223344556677889900aabbccddeeff"
	const email = "cureypizzella9802@outlook.com"
	loginURL := "https://platform.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview"
	evaluated := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(12 * time.Second))
		respond := func(call cdpMessage, result map[string]any) {
			if err := conn.WriteJSON(cdpResponse{Id: call.Id, Result: result}); err != nil {
				t.Error(err)
			}
		}
		navigateFrame := func(loader, address string) {
			if err := conn.WriteJSON(map[string]any{"method": "Page.frameNavigated", "params": map[string]any{
				"frame": map[string]any{"id": "root", "parentId": "", "loaderId": loader, "url": address},
			}}); err != nil {
				t.Error(err)
			}
		}
		for {
			var call cdpMessage
			if conn.ReadJSON(&call) != nil {
				return
			}
			switch call.Method {
			case "Target.createTarget":
				respond(call, map[string]any{"targetId": targetID})
			case "Target.getTargetInfo":
				respond(call, map[string]any{"targetInfo": map[string]any{"targetId": targetID, "type": "page"}})
			case "Target.activateTarget":
				respond(call, nil)
			case "Page.getFrameTree":
				respond(call, map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": "root"}}})
			case "Page.enable", "Network.enable":
				respond(call, nil)
			case "Page.navigate":
				respond(call, nil)
				navigateFrame("billing", mofaPlatformBillingURL)
				time.Sleep(5 * time.Second)
				navigateFrame("login", loginURL)
			case "Page.createIsolatedWorld":
				respond(call, map[string]any{"executionContextId": 44})
			case "Runtime.evaluate":
				expression, _ := call.Params["expression"].(string)
				if !strings.Contains(expression, `"`+email+`"`) {
					t.Errorf("platform session script arguments = %s", expression)
				}
				evaluated <- expression
				respond(call, map[string]any{"result": map[string]any{"value": "submitted"}})
				navigateFrame("billing-ready", mofaPlatformBillingURL)
			case "Target.closeTarget":
				t.Error("billing tab was closed after the delayed login")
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
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	status, err := browser.openMofaPlatformBilling(ctx, email, "", "", nil, nil)
	if err != nil || status != mofaPlatformBillingOpened {
		t.Fatalf("billing status = %q, err = %v", status, err)
	}
	if len(evaluated) != 1 {
		t.Fatal("the signed-in platform account was not clicked after a delayed login redirect")
	}
}

func TestMofaPlatformBillingWaitsWhenAlreadyOnBilling(t *testing.T) {
	const targetID = "0123456789abcdef0123456789abcdef"
	evaluated := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(mofaPlatformBillingSettle + 2*time.Second))
		respond := func(call cdpMessage, result map[string]any) {
			if err := conn.WriteJSON(cdpResponse{Id: call.Id, Result: result}); err != nil {
				t.Error(err)
			}
		}
		for {
			var call cdpMessage
			if conn.ReadJSON(&call) != nil {
				return
			}
			switch call.Method {
			case "Target.createTarget":
				respond(call, map[string]any{"targetId": targetID})
			case "Target.getTargetInfo":
				respond(call, map[string]any{"targetInfo": map[string]any{"targetId": targetID, "type": "page"}})
			case "Target.activateTarget":
				respond(call, nil)
			case "Page.getFrameTree":
				respond(call, map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": "root"}}})
			case "Page.enable", "Network.enable":
				respond(call, nil)
			case "Page.navigate":
				respond(call, nil)
				if err := conn.WriteJSON(map[string]any{"method": "Page.frameNavigated", "params": map[string]any{
					"frame": map[string]any{"id": "root", "parentId": "", "loaderId": "billing", "url": mofaPlatformBillingURL},
				}}); err != nil {
					t.Error(err)
				}
			case "Page.createIsolatedWorld", "Runtime.evaluate":
				t.Error("already-open billing session started a login script")
				evaluated <- call.Method
				respond(call, map[string]any{"executionContextId": 1, "result": map[string]any{"value": "manual"}})
			case "Target.closeTarget":
				t.Error("billing tab was closed while it stayed on the overview")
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
	ctx, cancel := context.WithTimeout(context.Background(), mofaPlatformBillingSettle+2*time.Second)
	defer cancel()
	started := time.Now()
	status, err := browser.openMofaPlatformBilling(ctx, "already@example.test", "", "", nil, nil)
	if err != nil || status != mofaPlatformBillingOpened {
		t.Fatalf("billing status = %q, err = %v", status, err)
	}
	if elapsed := time.Since(started); elapsed < mofaPlatformBillingSettle {
		t.Fatalf("returned in %s, want to wait for a login redirect", elapsed)
	}
	if len(evaluated) != 0 {
		t.Fatal("already-open billing session started a login script")
	}
}

func TestMofaPlatformBillingLogsInThenKeepsTheTab(t *testing.T) {
	const targetID = "aabbccddeeff00112233445566778899"
	const email = "billing@example.invalid"
	const password = "stored-pass"
	const loginURL = "https://auth.openai.com/log-in/password?state=platform-oauth"
	closed := make(chan struct{}, 1)
	evaluated := make(chan string, 1)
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
		navigateFrame := func(loader, address string) {
			if err := conn.WriteJSON(map[string]any{"method": "Page.frameNavigated", "params": map[string]any{
				"frame": map[string]any{"id": "root", "parentId": "", "loaderId": loader, "url": address},
			}}); err != nil {
				t.Error(err)
			}
		}
		for {
			var call cdpMessage
			if conn.ReadJSON(&call) != nil {
				select {
				case closed <- struct{}{}:
				default:
				}
				return
			}
			switch call.Method {
			case "Target.createTarget":
				if call.Params["url"] != "about:blank" || call.Params["background"] != true {
					t.Error("billing tab was not opened from a blank background page")
				}
				respond(call, map[string]any{"targetId": targetID})
			case "Target.getTargetInfo":
				respond(call, map[string]any{"targetInfo": map[string]any{"targetId": targetID, "type": "page"}})
			case "Target.activateTarget":
				respond(call, nil)
			case "Page.getFrameTree":
				respond(call, map[string]any{"frameTree": map[string]any{"frame": map[string]any{"id": "root"}}})
			case "Page.enable", "Network.enable":
				respond(call, nil)
			case "Page.navigate":
				if call.Params["url"] != mofaPlatformBillingURL {
					t.Errorf("navigated to %v, want the billing overview", call.Params["url"])
				}
				respond(call, nil)
				navigateFrame("login", loginURL)
			case "Page.createIsolatedWorld":
				if call.Params["frameId"] != "root" || call.Params["worldName"] != "ant-mofa-oauth-login" {
					t.Error("login world was not created on the billing tab")
				}
				respond(call, map[string]any{"executionContextId": 41})
			case "Runtime.evaluate":
				expression, _ := call.Params["expression"].(string)
				if call.Params["contextId"] != float64(41) || !strings.Contains(expression, `"`+email+`"`) || !strings.Contains(expression, `"`+password+`"`) {
					t.Errorf("login script arguments = %s", expression)
				}
				evaluated <- expression
				respond(call, map[string]any{"result": map[string]any{"value": "submitted"}})
				navigateFrame("billing", mofaPlatformBillingURL)
			case "Target.closeTarget":
				t.Error("billing tab was closed after login")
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
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var phases []string
	status, err := browser.openMofaPlatformBilling(ctx, email, password, "", func(func(context.Context) error) {}, func(phase string) {
		phases = append(phases, phase)
	})
	if err != nil || status != mofaPlatformBillingOpened {
		t.Fatalf("billing status = %q, err = %v", status, err)
	}
	if len(evaluated) != 1 {
		t.Fatal("stored password was not submitted on the platform login page")
	}
	if len(phases) == 0 || phases[0] != mofaPlatformBillingOpeningPhase {
		t.Fatalf("phases = %v", phases)
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("page socket was not closed after the billing page loaded")
	}
}
