package backend

import (
	_ "embed"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

//go:embed mofa_oauth_retry.js
var mofaOAuthRetryScript string

const mofaOAuthRetryLimit = 2

type mofaOAuthRecovery struct {
	frameID, initialURL, state string
	address, loader            string
	requestURL, requestLoader  string
	requestGET, transient      bool
	leftInitial                bool
	probe, action, attempts    int
	allowReload                bool
	retryPath, retryLoader     string
}

func (r *mofaOAuthRecovery) observe(msg mofaOAuthCDPEvent) string {
	p := msg.Params
	if r.action != 0 && msg.Id == r.action {
		r.action = 0
		result, _ := msg.Result["result"].(map[string]any)
		if result["value"] != "retry_password" {
			r.retryPath, r.retryLoader = "", ""
		}
	}
	if msg.Method == "Network.requestWillBeSent" && p.FrameID == r.frameID && p.Type == "Document" {
		if p.Request.URL != r.initialURL || p.Request.Method != http.MethodGet {
			r.leftInitial = true
		}
		// Redirects of a POST can use GET with the same loader. They do not
		// establish that this authorization step is safe to replay.
		get := p.Request.Method == http.MethodGet && p.LoaderID != "" && (p.LoaderID != r.requestLoader || r.requestGET)
		r.requestURL, r.requestLoader, r.requestGET = p.Request.URL, p.LoaderID, get
		r.transient, r.probe = false, 0
	}
	if msg.Method == "Network.requestWillBeSent" && p.FrameID == r.frameID && (p.Type == "XHR" || p.Type == "Fetch") &&
		p.Request.Method != http.MethodGet && p.Request.Method != http.MethodHead {
		// Consent and login can submit through JavaScript without navigating.
		r.requestGET, r.probe, r.leftInitial = false, 0, true
	}
	if msg.Method == "Network.responseReceived" && p.FrameID == r.frameID && p.Type == "Document" && p.LoaderID == r.requestLoader && p.Response.URL == r.requestURL {
		switch p.Response.Status {
		case http.StatusRequestTimeout, http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			r.transient = true
		default:
			r.transient = false
		}
	}
	if address, loader, ok := mofaOAuthMainNavigation(msg, r.frameID); ok {
		if address != r.initialURL && address != "about:blank" {
			r.leftInitial = true
		}
		if address != r.address || loader != "" && loader != r.loader {
			r.probe = 0
		}
		r.address = address
		if loader != "" {
			r.loader = loader
		}
		if r.retryPath != "" && loader != "" && loader != r.retryLoader && address != "about:blank" {
			path := r.retryPath
			r.retryPath, r.retryLoader = "", ""
			if u := r.authURL(address); u != nil && u.EscapedPath() == path {
				return path
			}
		}
	}
	return ""
}

func (r *mofaOAuthRecovery) authURL(address string) *url.URL {
	u := mofaOpenAIAuthURL(address)
	if u == nil || u.Fragment != "" {
		return nil
	}
	query, err := url.ParseQuery(u.RawQuery)
	states := query["state"]
	if err != nil || query.Has("code") || query.Has("error") || len(states) != 0 && (len(states) != 1 || states[0] != r.state) {
		return nil
	}
	return u
}

func (r *mofaOAuthRecovery) inspect(send func(string, map[string]any) (int, error), retryDue bool) (int, bool, error) {
	if r.probe != 0 || r.action != 0 {
		return 0, false, nil
	}
	canRetry := retryDue && r.attempts < mofaOAuthRetryLimit
	if canRetry && !r.leftInitial && r.requestGET && r.requestURL == r.initialURL && (r.address == "" || r.address == "about:blank") {
		// The original authorization request is still pending in a blank tab.
		r.attempts++
		id, err := send("Page.navigate", map[string]any{"url": r.initialURL, "frameId": r.frameID})
		return id, true, err
	}
	u := r.authURL(r.address)
	if u == nil || r.loader == "" || r.requestLoader != "" && r.requestLoader != r.loader {
		return 0, false, nil
	}
	path := u.EscapedPath()
	loginTimeout := canRetry && path == "/log-in/password"
	initial := !r.leftInitial && r.address == r.initialURL
	chooser := path == "/choose-an-account"
	waiting := path == "/oauth/authorize" || chooser || mofaOAuthConsentPath(path)
	r.allowReload = canRetry && r.requestGET && r.requestURL == r.address && waiting && (initial || r.transient)
	// Account selection can render an expired session in place after a POST.
	// Reading that error is independent of whether a GET may be retried.
	if !chooser && !r.allowReload && !loginTimeout {
		return 0, false, nil
	}
	id, err := r.evaluate(send, false)
	r.probe = id
	return 0, false, err
}

func (r *mofaOAuthRecovery) resume(msg mofaOAuthCDPEvent, send func(string, map[string]any) (int, error)) (bool, error) {
	r.probe = 0
	if msg.Error != nil {
		return false, nil
	}
	result, _ := msg.Result["result"].(map[string]any)
	switch result["value"] {
	case "session_ended":
		if u := r.authURL(r.address); u != nil && u.EscapedPath() == "/choose-an-account" {
			return false, errMofaOAuthSessionEnded
		}
		return false, nil
	case true:
		if !r.allowReload {
			return false, nil
		}
		r.attempts++
		_, err := send("Page.reload", map[string]any{"loaderId": r.loader})
		return true, err
	case "retry_password":
		if u := r.authURL(r.address); u == nil || u.EscapedPath() != "/log-in/password" {
			return false, nil
		}
		r.attempts++
		// Re-arm the password identity check only when Try again opens a new
		// verified password document. A stationary or late reply adds no fill.
		r.retryPath, r.retryLoader = "/log-in/password", r.loader
		var err error
		r.action, err = r.evaluate(send, true)
		return true, err
	default:
		return false, nil
	}
}

func (r *mofaOAuthRecovery) evaluate(send func(string, map[string]any) (int, error), click bool) (int, error) {
	args, _ := json.Marshal([]any{r.address, r.allowReload, r.transient, click})
	expression := "(" + strings.TrimSpace(mofaOAuthRetryScript) + ")(" + string(args) + ")"
	return send("Runtime.evaluate", map[string]any{"expression": expression, "returnByValue": true})
}
