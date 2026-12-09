package backend

import (
	_ "embed"
	"encoding/json"
	"net/url"
	"strings"
	"time"
)

//go:embed mofa_oauth_account_chooser.js
var mofaOAuthAccountChooserScript string

//go:embed mofa_oauth_login.js
var mofaOAuthLoginScript string

//go:embed mofa_oauth_totp.js
var mofaOAuthTotpScript string

//go:embed mofa_platform_login.js
var mofaPlatformLoginScript string

type mofaOAuthAccountPages struct {
	frameID, email, password, totpSecret, state string
	observing                                   bool
	committedAuth                               bool
	platformHost                                bool
	attempted                                   map[string]bool
	manualLogin                                 bool

	address, loaderID, path string
	injectFrame             string
	phase                   string
	world, evaluation       int
}

func mofaOAuthMainNavigation(msg mofaOAuthCDPEvent, frameID string) (address, loaderID string, ok bool) {
	switch msg.Method {
	case "Page.frameNavigated":
		frame := msg.Params.Frame
		if frame.ID == frameID && frame.ParentID == "" {
			return frame.URL, frame.LoaderID, true
		}
	case "Page.navigatedWithinDocument":
		if msg.Params.FrameID == frameID {
			return msg.Params.URL, "", true
		}
	}
	return "", "", false
}

func (p *mofaOAuthAccountPages) startedLogin() bool {
	return p.attempted["/log-in"] || p.attempted["/log-in/password"] || p.attempted["/login"]
}

func (p *mofaOAuthAccountPages) navigate(address, loaderID string, send func(string, map[string]any) (int, error)) (string, error) {
	if address == "about:blank" && !p.committedAuth {
		return "", nil
	}
	if address == p.address && (loaderID == "" || loaderID == p.loaderID) {
		return p.phase, nil
	}
	// A late isolated-world or evaluate reply belongs to the previous document.
	p.world, p.evaluation = 0, 0
	p.address, p.loaderID, p.phase = address, loaderID, ""
	if mofaPlatformLoginURL(address) != nil {
		p.committedAuth = true
		if p.injectFrame == "" {
			p.injectFrame = p.frameID
		}
		return p.startIsolatedLogin("/login", "ant-mofa-platform-login", send)
	}
	u := mofaOpenAIAuthURL(address)
	if u == nil {
		if p.state != "" {
			p.observing = false
		}
		return "", nil
	}
	p.committedAuth = true
	if p.state != "" {
		query, err := url.ParseQuery(u.RawQuery)
		if states := query["state"]; err != nil || len(states) != 0 && (len(states) != 1 || states[0] != p.state) {
			p.observing = false
			return "", nil
		}
	}
	p.path = u.EscapedPath()
	worldName := "ant-mofa-oauth-login"
	switch {
	case p.path == "/log-in" || p.path == "/log-in/password":
		p.phase = mofaOAuthLoginRequiredPhase
		if p.manualLogin && !(p.path == "/log-in/password" && p.password != "") {
			return p.phase, nil
		}
	case p.path == "/choose-an-account":
		worldName = "ant-mofa-oauth-chooser"
	case strings.HasPrefix(p.path, "/mfa-challenge"):
		worldName = "ant-mofa-oauth-totp"
	default:
		return "", nil
	}
	return p.startIsolatedLogin(p.path, worldName, send)
}

func (p *mofaOAuthAccountPages) startIsolatedLogin(path, worldName string, send func(string, map[string]any) (int, error)) (string, error) {
	p.path = path
	if p.attempted[path] {
		if worldName == "ant-mofa-oauth-totp" {
			p.phase = mofaOAuthVerificationRequiredPhase
		}
		return p.phase, nil
	}
	if p.attempted == nil {
		p.attempted = make(map[string]bool)
	}
	p.attempted[path] = true
	if worldName != "ant-mofa-oauth-chooser" {
		p.phase = mofaOAuthLoggingInPhase
	}
	frameID := p.injectFrame
	if frameID == "" {
		frameID = p.frameID
	}
	world, err := send("Page.createIsolatedWorld", map[string]any{"frameId": frameID, "worldName": worldName})
	p.world = world
	return p.phase, err
}

func (p *mofaOAuthAccountPages) handle(msg mofaOAuthCDPEvent, challenge bool, send func(string, map[string]any) (int, error)) (string, error) {
	if !p.observing {
		return "", nil
	}
	if challenge {
		p.world, p.evaluation = 0, 0
		return "", nil
	}
	if address, loaderID, ok := mofaOAuthMainNavigation(msg, p.frameID); ok {
		p.injectFrame = p.frameID
		p.platformHost = mofaPlatformLoginURL(address) != nil
		return p.navigate(address, loaderID, send)
	}
	if msg.Method == "Page.frameNavigated" {
		frame := msg.Params.Frame
		if p.platformHost && frame.ParentID == p.frameID && mofaOpenAIAuthURL(frame.URL) != nil {
			p.injectFrame = frame.ID
			return p.navigate(frame.URL, frame.LoaderID, send)
		}
	}
	if p.world != 0 && msg.Id == p.world {
		p.world = 0
		contextID, _ := msg.Result["executionContextId"].(float64)
		if msg.Error != nil || contextID <= 0 {
			return p.handOffLogin(), nil
		}
		args := []string{p.address, p.email, p.password}
		script := mofaOAuthLoginScript
		if mofaPlatformLoginURL(p.address) != nil {
			script = mofaPlatformLoginScript
			args = []string{p.address, p.email, p.password}
		} else if p.path == "/choose-an-account" {
			script = mofaOAuthAccountChooserScript
			args = []string{p.address, p.email}
		} else if strings.HasPrefix(p.path, "/mfa-challenge") {
			script = mofaOAuthTotpScript
			code := ""
			if p.totpSecret != "" {
				if generated, err := mofaTOTP(p.totpSecret, time.Now()); err == nil {
					code = generated
				}
			}
			args = []string{p.address, p.totpSecret, code}
		}
		arguments, err := json.Marshal(args)
		if err != nil {
			return "", err
		}
		// Keep reading navigation and callback events while the page renders its form.
		p.evaluation, err = send("Runtime.evaluate", map[string]any{
			"contextId": contextID, "expression": "(" + script + ")(" + string(arguments) + ")",
			"awaitPromise": true, "returnByValue": true,
		})
		return "", err
	}
	if p.evaluation != 0 && msg.Id == p.evaluation {
		p.evaluation = 0
		if p.path == "/choose-an-account" {
			return "", nil
		}
		result, _ := msg.Result["result"].(map[string]any)
		if result["value"] == "submitted" {
			return "", nil
		}
		if mofaPlatformLoginURL(p.address) != nil {
			return p.handOffLogin(), nil
		}
		if p.path == "/log-in" && result["value"] == "email_ready" {
			p.manualLogin = true
			p.phase = mofaOAuthEmailEnteredPhase
			return p.phase, nil
		}
		// A destroyed execution context can be a successful form navigation.
		// Yield this document but allow the next verified login step to run.
		if result["value"] == "manual" {
			p.manualLogin = true
		}
		if strings.HasPrefix(p.path, "/mfa-challenge") {
			if p.phase == mofaOAuthLoggingInPhase {
				p.phase = mofaOAuthVerificationRequiredPhase
				return p.phase, nil
			}
			return "", nil
		}
		return p.handOffLogin(), nil
	}
	return "", nil
}

func (p *mofaOAuthAccountPages) handOffLogin() string {
	if p.phase == mofaOAuthLoggingInPhase {
		p.phase = mofaOAuthLoginRequiredPhase
		return p.phase
	}
	return ""
}
