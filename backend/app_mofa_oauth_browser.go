package backend

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode"
)

var (
	errMofaOAuthPage          = errors.New("无法打开或连接本实例的 OpenAI 授权页，请重试")
	errMofaOAuthClosed        = errors.New("OpenAI 授权页已关闭或连接中断，请重新发起导入")
	errMofaOAuthCallback      = errors.New("OpenAI 授权回调与当前导入不匹配，请重新发起导入")
	errMofaOAuthDenied        = errors.New("OpenAI 未授予授权，请在同一实例重新发起并完成授权")
	errMofaOAuthLoginRequired = errors.New("OpenAI 授权需要登录，请在所选浏览器实例中登录后重新导入")
	errMofaOAuthSessionEnded  = errors.New("OpenAI 登录会话已失效（invalid_state）。请在此实例重新登录 ChatGPT 后，再点击「导入到 MOFA」")
)

const (
	mofaOAuthWaitTimeout               = 6 * time.Minute
	mofaOAuthChooserInterval           = 2 * time.Second
	mofaOAuthWaitingPhase              = "waiting_for_oauth"
	mofaOAuthRetryingPhase             = "retrying_oauth"
	mofaOAuthLoggingInPhase            = "logging_in"
	mofaOAuthEmailEnteredPhase         = "email_entered"
	mofaOAuthLoginRequiredPhase        = "login_required"
	mofaOAuthVerificationRequiredPhase = "verification_required"
)

type mofaOAuthCDPEvent struct {
	cdpResponse
	Method string `json:"method"`
	Params struct {
		RequestID    string `json:"requestId"`
		FrameID      string `json:"frameId"`
		LoaderID     string `json:"loaderId"`
		ResourceType string `json:"resourceType"`
		Type         string `json:"type"`
		URL          string `json:"url"`
		Frame        struct {
			ID       string `json:"id"`
			LoaderID string `json:"loaderId"`
			ParentID string `json:"parentId"`
			URL      string `json:"url"`
		} `json:"frame"`
		Request struct {
			URL    string `json:"url"`
			Method string `json:"method"`
		} `json:"request"`
		Response struct {
			URL     string         `json:"url"`
			Status  int            `json:"status"`
			Headers map[string]any `json:"headers"`
		} `json:"response"`
	} `json:"params"`
}

func (b mofaBrowser) waitMofaOAuth(ctx context.Context, flow mofaStockOAuth, email, password, totpSecret string, opened func(show func(context.Context) error), progress func(string)) (string, string, error) {
	return b.waitMofaOAuthWithRetry(ctx, flow, email, password, totpSecret, opened, progress, 30*time.Second)
}

func (b mofaBrowser) waitMofaOAuthWithRetry(ctx context.Context, flow mofaStockOAuth, email, password, totpSecret string, opened func(show func(context.Context) error), progress func(string), retryDelay time.Duration) (code, state string, err error) {
	ctx, cancel := context.WithTimeout(ctx, mofaOAuthWaitTimeout)
	tab, closeTab, err := b.openBackgroundTab(ctx)
	if err != nil {
		cancel()
		return "", "", err
	}
	var tabMu sync.Mutex
	keepTab := false
	defer func() {
		cancel()
		tabMu.Lock()
		defer tabMu.Unlock()
		if !keepTab {
			closeTab()
		}
	}()
	conn, err := cdpDialWebSocket(tab.Socket)
	if err != nil {
		return "", "", errMofaOAuthPage
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	conn.SetReadLimit(2 << 20)
	deadline, _ := ctx.Deadline()
	_ = conn.SetReadDeadline(deadline)
	events := make(chan mofaOAuthCDPEvent, 32)
	go func() {
		defer close(events)
		for {
			var msg mofaOAuthCDPEvent
			if conn.ReadJSON(&msg) != nil {
				return
			}
			select {
			case events <- msg:
			case <-ctx.Done():
				return
			}
		}
	}()

	var nextID int
	send := func(method string, params map[string]any) (int, error) {
		nextID++
		_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
		return nextID, conn.WriteJSON(cdpMessage{Id: nextID, Method: method, Params: params})
	}
	readResult := func(id int) (map[string]any, error) {
		for msg := range events {
			if msg.Id == id {
				if msg.Error != nil {
					return nil, errMofaOAuthPage
				}
				return msg.Result, nil
			}
		}
		return nil, errMofaOAuthClosed
	}
	frameCommand, err := send("Page.getFrameTree", nil)
	if err != nil {
		return "", "", errMofaOAuthPage
	}
	frames, err := readResult(frameCommand)
	tree, _ := frames["frameTree"].(map[string]any)
	mainFrame, _ := tree["frame"].(map[string]any)
	frameID, _ := mainFrame["id"].(string)
	if err != nil || frameID == "" {
		return "", "", errMofaOAuthPage
	}

	// The native OAuth callback belongs to this tab. Consume its document
	// request before it reaches any other app listening on the fixed port.
	enable, err := send("Fetch.enable", map[string]any{"patterns": []map[string]string{{
		"urlPattern": mofaOAuthRedirectURI + "*", "resourceType": "Document", "requestStage": "Request",
	}}})
	if err != nil {
		return "", "", errMofaOAuthPage
	}
	if _, err := readResult(enable); err != nil {
		return "", "", errMofaOAuthPage
	}
	accountPages := mofaOAuthAccountPages{frameID: frameID, email: mofaStockEmail(email), password: password, totpSecret: totpSecret, state: flow.State}
	observe, err := send("Page.enable", nil)
	if err != nil {
		return "", "", errMofaOAuthPage
	}
	_, err = readResult(observe)
	accountPages.observing = err == nil && accountPages.email != ""
	if err == nil {
		network, err := send("Network.enable", map[string]any{"maxPostDataSize": 0})
		if err != nil {
			return "", "", errMofaOAuthPage
		}
		// OAuth can still finish without network events. Recovery then has no proof of a safe GET.
		_, _ = readResult(network)
	}
	navigate, err := send("Page.navigate", map[string]any{"url": flow.AuthURL})
	if err != nil {
		return "", "", errMofaOAuthPage
	}
	showAuthorization := func(requestCtx context.Context) error {
		tabMu.Lock()
		defer tabMu.Unlock()
		if ctx.Err() != nil || requestCtx.Err() != nil {
			return errMofaOAuthClosed
		}
		// An explicit request may select the tab just as the flow finishes.
		// Leave it open even if its activation response arrives too late.
		keepTab = true
		showCtx, cancel := context.WithTimeout(requestCtx, 3*time.Second)
		defer cancel()
		stop := context.AfterFunc(ctx, cancel)
		defer stop()
		return b.activateOAuthTab(showCtx, tab.ID)
	}
	if opened != nil {
		opened(showAuthorization)
	}
	page := mofaOAuthPageProgress{frameID: frameID}
	recovery := mofaOAuthRecovery{frameID: frameID, initialURL: flow.AuthURL, state: flow.State}
	// Detect a terminal chooser error promptly without speeding up page retries.
	nextRetry := time.Now().Add(retryDelay)
	retryTimer := time.NewTicker(min(retryDelay, mofaOAuthChooserInterval))
	defer retryTimer.Stop()
	phase := mofaOAuthWaitingPhase
	retrying := false
	reportRetry := func() {
		retrying = true
		if progress != nil {
			progress(mofaOAuthRetryingPhase)
		}
	}
	if progress != nil {
		progress(phase)
	}
	for {
		var msg mofaOAuthCDPEvent
		var ok bool
		// Drain browser events before considering a retry so a queued navigation
		// or callback wins over the timer.
		select {
		case msg, ok = <-events:
		default:
			select {
			case msg, ok = <-events:
			case <-ctx.Done():
			case tick := <-retryTimer.C:
				retryDue := !tick.Before(nextRetry)
				if retryDue {
					nextRetry = tick.Add(retryDelay)
				}
				if ctx.Err() == nil && page.challengeLoader == "" {
					id, started, err := recovery.inspect(send, retryDue)
					if err != nil {
						return "", "", errMofaOAuthClosed
					}
					if started {
						navigate = id
						reportRetry()
					}
				}
				continue
			}
		}
		if !ok {
			if !time.Now().Before(deadline) {
				switch phase {
				case mofaOAuthEmailEnteredPhase:
					return "", "", errors.New("等待确认邮箱超时，请重新导入，在 OpenAI 授权页核对邮箱后点击 Continue（继续）。")
				case mofaOAuthVerificationRequiredPhase:
					return "", "", errors.New("等待 OpenAI 安全验证超时，请重新导入并在授权页完成验证")
				}
				return "", "", errors.New("等待 OpenAI 授权超时，请重新发起导入")
			}
			return "", "", errMofaOAuthClosed
		}
		if msg.Id == navigate && (msg.Error != nil || msg.Result["errorText"] != nil || msg.Result["isDownload"] == true) {
			return "", "", errMofaOAuthPage
		}
		if msg.Method != "Fetch.requestPaused" || msg.Params.RequestID == "" {
			next := page.observe(msg)
			if accountPages.email == "" && next == mofaOAuthLoginRequiredPhase {
				// The replacement page is interactive. Don't report an automatic login.
				next = mofaOAuthWaitingPhase
			}
			if restarted := recovery.observe(msg); restarted != "" {
				delete(accountPages.attempted, restarted)
			}
			if page.challengeLoader != "" {
				recovery.probe = 0
			}
			if recovery.probe != 0 && msg.Id == recovery.probe {
				started, err := recovery.resume(msg, send)
				if errors.Is(err, errMofaOAuthSessionEnded) {
					return "", "", err
				}
				if err != nil {
					return "", "", errMofaOAuthClosed
				}
				if started {
					reportRetry()
				}
			}
			loginPhase, err := accountPages.handle(msg, page.challengeLoader != "", send)
			if err != nil {
				return "", "", errMofaOAuthClosed
			}
			if loginPhase != "" {
				next = loginPhase
			} else if next == "" && (phase == mofaOAuthLoggingInPhase || phase == mofaOAuthEmailEnteredPhase) {
				// Hand an unfamiliar OpenAI sign-in step to the user. A
				// redirect to an external identity provider stays interactive.
				if address, _, ok := mofaOAuthMainNavigation(msg, frameID); ok {
					if mofaOpenAIAuthURL(address) != nil {
						next = mofaOAuthLoginRequiredPhase
					} else {
						next = mofaOAuthWaitingPhase
					}
				}
			}
			if next == "" {
				continue
			}
			if next != phase || retrying {
				phase = next
				retrying = false
				if progress != nil {
					progress(phase)
				}
			}
			continue
		}
		if msg.Params.FrameID != frameID || msg.Params.ResourceType != "Document" || msg.Params.Request.Method != http.MethodGet {
			if _, err := send("Fetch.failRequest", map[string]any{"requestId": msg.Params.RequestID, "errorReason": "BlockedByClient"}); err != nil {
				return "", "", errMofaOAuthClosed
			}
			continue
		}
		code, state, callbackErr := parseMofaOAuthCallback(msg.Params.Request.URL, flow.State)
		// A 204 leaves the authorization response out of the page's committed
		// navigation history. Wait for Chrome to acknowledge before disconnecting.
		finish, err := send("Fetch.fulfillRequest", map[string]any{
			"requestId": msg.Params.RequestID, "responseCode": http.StatusNoContent,
			"responseHeaders": []map[string]string{{"name": "Cache-Control", "value": "no-store"}},
		})
		if err != nil {
			return "", "", errMofaOAuthClosed
		}
		if _, err := readResult(finish); err != nil {
			return "", "", errMofaOAuthClosed
		}
		return code, state, callbackErr
	}
}

type mofaOAuthPageProgress struct {
	frameID         string
	challengeLoader string
}

func (p *mofaOAuthPageProgress) observe(msg mofaOAuthCDPEvent) string {
	switch {
	case msg.Method == "Network.responseReceived" && msg.Params.FrameID == p.frameID &&
		msg.Params.Type == "Document" && msg.Params.LoaderID != "" && mofaOpenAIAuthURL(msg.Params.Response.URL) != nil:
		for name, value := range msg.Params.Response.Headers {
			header, _ := value.(string)
			if strings.EqualFold(name, "cf-mitigated") && strings.EqualFold(strings.TrimSpace(header), "challenge") {
				p.challengeLoader = msg.Params.LoaderID
				return mofaOAuthVerificationRequiredPhase
			}
		}
	case msg.Method == "Page.frameNavigated" && msg.Params.Frame.ID == p.frameID && msg.Params.Frame.ParentID == "":
		next := mofaAuthPagePhase(msg.Params.Frame.URL)
		if p.challengeLoader == "" {
			return next
		}
		// The challenge response and its ensuing navigation share a loader.
		if msg.Params.Frame.LoaderID != p.challengeLoader {
			p.challengeLoader = ""
			if next == "" {
				return mofaOAuthWaitingPhase
			}
			return next
		}
	case msg.Method == "Page.navigatedWithinDocument" && msg.Params.FrameID == p.frameID && p.challengeLoader == "":
		return mofaAuthPagePhase(msg.Params.URL)
	}
	return ""
}

func mofaOpenAIAuthURL(address string) *url.URL {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host != "auth.openai.com" || u.User != nil {
		return nil
	}
	return u
}

func mofaPlatformLoginURL(address string) *url.URL {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host != "platform.openai.com" || u.User != nil {
		return nil
	}
	path := u.EscapedPath()
	if path != "/login" && path != "/login/" {
		return nil
	}
	return u
}

func mofaAuthPagePhase(address string) string {
	u := mofaOpenAIAuthURL(address)
	if u == nil {
		return ""
	}
	path := u.EscapedPath()
	switch {
	case path == "/log-in" || path == "/log-in/password" || path == "/log-in-or-create-account":
		return mofaOAuthLoginRequiredPhase
	case path == "/email-verification" || path == "/mfa-challenge" || strings.HasPrefix(path, "/mfa-challenge/"):
		return mofaOAuthVerificationRequiredPhase
	case path == "/oauth/authorize" || path == "/choose-an-account" || mofaOAuthConsentPath(path):
		return mofaOAuthWaitingPhase
	default:
		return ""
	}
}

func mofaOAuthConsentPath(path string) bool {
	return path == "/consent" || path == "/sign-in-with-chatgpt/codex/consent"
}

func parseMofaOAuthCallback(address, expectedState string) (code, state string, err error) {
	if len(address) > 8192 || !strings.HasPrefix(address, mofaOAuthRedirectURI+"?") || strings.Contains(address, "#") {
		return "", "", errMofaOAuthCallback
	}
	values, err := url.ParseQuery(strings.TrimPrefix(address, mofaOAuthRedirectURI+"?"))
	states := values["state"]
	if err != nil || expectedState == "" || len(states) != 1 || subtle.ConstantTimeCompare([]byte(states[0]), []byte(expectedState)) != 1 {
		return "", "", errMofaOAuthCallback
	}
	if errs := values["error"]; len(errs) != 0 {
		if len(errs) == 1 && errs[0] == "login_required" {
			return "", "", errMofaOAuthLoginRequired
		}
		return "", "", errMofaOAuthDenied
	}
	codes := values["code"]
	if len(codes) != 1 || codes[0] == "" || len(codes[0]) > 4096 || strings.ContainsFunc(codes[0], func(r rune) bool {
		return unicode.IsControl(r) || unicode.IsSpace(r)
	}) {
		return "", "", errMofaOAuthCallback
	}
	return codes[0], states[0], nil
}
