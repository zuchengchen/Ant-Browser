package backend

import (
	"context"
	"errors"
	"net"
	"net/url"
	"strings"
	"time"
)

const (
	mofaPlatformBillingURL           = "https://platform.openai.com/settings/organization/billing/overview"
	mofaPlatformBillingTimeout       = 90 * time.Second
	mofaPlatformBillingSettle        = 15 * time.Second
	mofaPlatformBillingOpened        = "opened"
	mofaPlatformBillingLoginRequired = "login_required"
	mofaPlatformBillingOpeningPhase  = "opening_billing"
	mofaPlatformBillingReadyPhase    = "billing_ready"
)

func mofaPlatformBillingPage(address string) bool {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "https" || u.Host != "platform.openai.com" || u.User != nil {
		return false
	}
	path := u.EscapedPath()
	return path == "/settings/organization/billing" || strings.HasPrefix(path, "/settings/organization/billing/")
}

func mofaPlatformAuthNavigation(address string) bool {
	return mofaPlatformLoginURL(address) != nil || mofaOpenAIAuthURL(address) != nil
}

func mofaBillingSettleTimedOut(err error, settleUntil time.Time) bool {
	if err == nil || settleUntil.IsZero() {
		return false
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func (b mofaBrowser) openMofaPlatformBilling(ctx context.Context, email, password, totpSecret string, opened func(show func(context.Context) error), progress func(string)) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, mofaPlatformBillingTimeout)
	tab, closeTab, err := b.openBackgroundTab(ctx)
	if err != nil {
		cancel()
		return "", err
	}
	// Leave the billing tab open so the user can continue if login needs a
	// human check. Only abandon it when the page socket cannot be attached.
	defer cancel()
	conn, err := cdpDialWebSocket(tab.Socket)
	if err != nil {
		closeTab()
		return "", errMofaOAuthPage
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	conn.SetReadLimit(2 << 20)
	deadline, _ := ctx.Deadline()
	_ = conn.SetReadDeadline(deadline)

	var nextID int
	send := func(method string, params map[string]any) (int, error) {
		nextID++
		_ = conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
		return nextID, conn.WriteJSON(cdpMessage{Id: nextID, Method: method, Params: params})
	}
	readResult := func(id int) (map[string]any, error) {
		for {
			var msg mofaOAuthCDPEvent
			if err := conn.ReadJSON(&msg); err != nil {
				return nil, err
			}
			if msg.Id == id {
				if msg.Error != nil {
					return nil, errMofaOAuthPage
				}
				return msg.Result, nil
			}
		}
	}
	frameCommand, err := send("Page.getFrameTree", nil)
	if err != nil {
		return "", errMofaOAuthPage
	}
	frames, err := readResult(frameCommand)
	tree, _ := frames["frameTree"].(map[string]any)
	mainFrame, _ := tree["frame"].(map[string]any)
	frameID, _ := mainFrame["id"].(string)
	if err != nil || frameID == "" {
		return "", errMofaOAuthPage
	}
	accountPages := mofaOAuthAccountPages{frameID: frameID, email: mofaStockEmail(email), password: password, totpSecret: totpSecret}
	observe, err := send("Page.enable", nil)
	if err != nil {
		return "", errMofaOAuthPage
	}
	_, err = readResult(observe)
	accountPages.observing = err == nil && accountPages.email != ""
	if err == nil {
		network, err := send("Network.enable", map[string]any{"maxPostDataSize": 0})
		if err != nil {
			return "", errMofaOAuthPage
		}
		_, _ = readResult(network)
	}
	navigate, err := send("Page.navigate", map[string]any{"url": mofaPlatformBillingURL})
	if err != nil {
		return "", errMofaOAuthPage
	}
	showBilling := func(requestCtx context.Context) error {
		if ctx.Err() != nil || requestCtx.Err() != nil {
			return errMofaOAuthClosed
		}
		showCtx, cancel := context.WithTimeout(requestCtx, 3*time.Second)
		defer cancel()
		stop := context.AfterFunc(ctx, cancel)
		defer stop()
		return b.activateOAuthTab(showCtx, tab.ID)
	}
	if opened != nil {
		opened(showBilling)
	}
	if progress != nil {
		progress(mofaPlatformBillingOpeningPhase)
	}
	_ = showBilling(ctx)
	page := mofaOAuthPageProgress{frameID: frameID}
	focused := make(map[string]bool)
	phase := mofaPlatformBillingOpeningPhase
	lastURL := ""
	sawAuth := false
	var settleUntil time.Time
	setReadDeadline := func() {
		deadline, ok := ctx.Deadline()
		if !settleUntil.IsZero() && (!ok || settleUntil.Before(deadline)) {
			_ = conn.SetReadDeadline(settleUntil)
			return
		}
		if ok {
			_ = conn.SetReadDeadline(deadline)
			return
		}
		_ = conn.SetReadDeadline(time.Time{})
	}
	for {
		setReadDeadline()
		var msg mofaOAuthCDPEvent
		if err := conn.ReadJSON(&msg); err != nil {
			if mofaPlatformBillingPage(lastURL) && (sawAuth || mofaBillingSettleTimedOut(err, settleUntil)) {
				_ = showBilling(ctx)
				return mofaPlatformBillingOpened, nil
			}
			return mofaPlatformBillingLoginRequired, nil
		}
		if msg.Id == navigate && (msg.Error != nil || msg.Result["errorText"] != nil || msg.Result["isDownload"] == true) {
			return "", errMofaOAuthPage
		}
		if address, _, ok := mofaOAuthMainNavigation(msg, frameID); ok {
			lastURL = address
			if mofaPlatformAuthNavigation(address) {
				sawAuth = true
				settleUntil = time.Time{}
			}
			if mofaPlatformBillingPage(address) {
				_ = showBilling(ctx)
				if sawAuth {
					return mofaPlatformBillingOpened, nil
				}
				settleUntil = time.Now().Add(mofaPlatformBillingSettle)
			}
		}
		next := page.observe(msg)
		loginPhase, err := accountPages.handle(msg, page.challengeLoader != "", send)
		if err != nil {
			return mofaPlatformBillingLoginRequired, nil
		}
		if loginPhase != "" {
			next = loginPhase
		} else if next == "" && (phase == mofaOAuthLoggingInPhase || phase == mofaOAuthEmailEnteredPhase) {
			if address, _, ok := mofaOAuthMainNavigation(msg, frameID); ok && mofaOpenAIAuthURL(address) != nil {
				next = mofaOAuthLoginRequiredPhase
			}
		}
		if next == "" {
			continue
		}
		if next != phase {
			phase = next
			if progress != nil {
				progress(phase)
			}
		}
		needsFocus := next == mofaOAuthEmailEnteredPhase || next == mofaOAuthLoginRequiredPhase || next == mofaOAuthVerificationRequiredPhase
		if next == mofaOAuthWaitingPhase && accountPages.startedLogin() {
			address, _, _ := mofaOAuthMainNavigation(msg, frameID)
			u := mofaOpenAIAuthURL(address)
			needsFocus = u != nil && mofaOAuthConsentPath(u.EscapedPath())
		}
		if needsFocus && !focused[next] {
			focused[next] = true
			_ = showBilling(ctx)
		}
	}
}
