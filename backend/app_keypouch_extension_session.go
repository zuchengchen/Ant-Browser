package backend

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type gptSessionCall = func(string, map[string]any) (map[string]any, error)

var chromiumExtensionID = regexp.MustCompile("^[a-p]{32}$")
var errGPTSessionWrite = errors.New("实例的内置扩展未能接收 GPT 登录凭据")
var errGPTLoginBusy = errors.New("目标实例已有 GPT 登录正在进行")

const gptRequestPage = "accounts.html?keypouch-login=1"

// Use Chromium's actual unpacked extension path: the runtime ID depends on
// the installation directory and is different from Ant's catalog ID.
func gptExtensionAt(items any, dir string) string {
	extensions, _ := items.([]any)
	for _, item := range extensions {
		ext, _ := item.(map[string]any)
		id, _ := ext["id"].(string)
		path, _ := ext["path"].(string)
		if chromiumExtensionID.MatchString(id) && sameGPTDirectory(path, dir) {
			return id
		}
	}
	return ""
}

func installGPTSession(ctx context.Context, port int, profileDir, extensionDir string, credential *localGPTCredential) error {
	return installGPTSessionWithReport(ctx, port, profileDir, extensionDir, credential, nil)
}

func installGPTSessionWithReport(ctx context.Context, port int, profileDir, extensionDir string, credential *localGPTCredential, issue func(origin string) any) error {
	write := `async function () { await this.remove('antLocalGPT'); return true }`
	args := []map[string]any{}
	if credential != nil {
		write = `async function (record) {
			const {validateLocalRecord} = await import(chrome.runtime.getURL('local.js'))
			validateLocalRecord(record)
			await this.set({antLocalGPT: record})
			return true
		}`
	}
	return withBuiltinExtensionPage(ctx, port, profileDir, extensionDir, "handoff.html", credential == nil, false, nil, func(page gptSessionCall, objectID, root string) error {
		if credential != nil {
			fields := gptCredentialFields(*credential)
			if issue != nil {
				if report := issue(strings.TrimSuffix(root, "/")); report != nil {
					fields["desktopLogin"] = report
					delete(fields, "loginBinding")
					delete(fields, "loginAttempt")
				}
			}
			args = []map[string]any{{"value": fields}}
		}
		if !callExtensionHandoff(page, objectID, write, args) {
			return errGPTSessionWrite
		}
		return nil
	})
}

func gptCredentialFields(credential localGPTCredential) map[string]any {
	fields := map[string]any{
		"site": credential.Site, "recordId": credential.RecordID, "email": credential.Email,
		"password": credential.Password, "totpSecret": credential.TOTPSecret, "rawInfo": credential.RawInfo,
	}
	if credential.LoginBinding != "" {
		fields["loginBinding"] = credential.LoginBinding
	}
	if credential.LoginAttempt != "" {
		fields["loginAttempt"] = credential.LoginAttempt
	}
	return fields
}

// A desktop request has no web ticket. Resolve its account only after the
// browser directory and the exact extension document have been verified.
func launchGPTSession(ctx context.Context, port int, profileDir, extensionDir, ticket string, load func() (localGPTCredential, error)) error {
	return withBuiltinExtensionPage(ctx, port, profileDir, extensionDir, gptRequestPage, false, true, nil, func(page gptSessionCall, objectID, _ string) error {
		credential, err := load()
		if err != nil {
			return err
		}
		launch := `async function (ticket, record) {
			try {
				const url = new URL(location.href)
				if (!url.searchParams.has('keypouch-login') && url.hash !== '#keypouch-login') {
					url.searchParams.set('keypouch-login', '1')
					history.replaceState(null, '', url.pathname + url.search + url.hash)
				}
			} catch {}
			const {startRequestedLogin, startDesktopLogin} = await import(chrome.runtime.getURL('accounts.js'))
			if (ticket === '') return await startDesktopLogin(record)
			return await startRequestedLogin(ticket, record)
		}`
		args := []map[string]any{{"value": ticket}, {"value": gptCredentialFields(credential)}}
		switch extensionHandoffValue(page, objectID, launch, args) {
		case true:
			return nil
		case "busy":
			return errGPTLoginBusy
		default:
			return errors.New("实例的内置扩展未能开始 GPT 登录")
		}
	})
}

func waitBrowserDebugVersion(ctx context.Context, port int) (cdpBrowserVersion, error) {
	var version cdpBrowserVersion
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	var last error
	for {
		last = fetchBrowserDebugJSONContext(ctx, keyPouchDebugClient, port, "/json/version", &version)
		if last == nil {
			return version, nil
		}
		select {
		case <-ctx.Done():
			if last != nil {
				return cdpBrowserVersion{}, last
			}
			return cdpBrowserVersion{}, errGPTCredentialTarget
		case <-ticker.C:
		}
	}
}

func loadUnpackedGPTExtension(browser gptSessionCall, dir string) (string, error) {
	loaded, err := browser(cdpMethodExtensionsLoad, map[string]any{"path": dir})
	if err != nil {
		return "", err
	}
	id, _ := loaded["id"].(string)
	if !chromiumExtensionID.MatchString(id) {
		return "", errGPTCredentialTarget
	}
	return id, nil
}

func withBuiltinExtensionPage(ctx context.Context, port int, profileDir, extensionDir, pagePath string, allowUnloaded, activateOnSuccess bool, checkExtension func(id string) (bool, error), apply func(page gptSessionCall, objectID, extensionRoot string) error) error {
	version, err := waitBrowserDebugVersion(ctx, port)
	if err != nil {
		return errGPTCredentialTarget
	}
	// Never follow a remote debugger URL supplied by the process on this port.
	addr := "127.0.0.1:" + strconv.Itoa(port)
	u, err := url.Parse(version.WebSocketDebuggerUrl)
	if err != nil || u.Scheme != "ws" || u.Host != addr || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		!strings.HasPrefix(u.Path, "/devtools/browser/") {
		return errGPTCredentialTarget
	}
	browser, closeBrowser, err := chatGPTCDP(ctx, chatGPTPageTarget{Socket: u.String()})
	if err != nil {
		return errGPTCredentialTarget
	}
	defer closeBrowser()
	tab, err := browser("Target.createTarget", map[string]any{"url": "chrome://version/", "background": true})
	id, _ := tab["targetId"].(string)
	if err != nil || id == "" {
		return errGPTCredentialTarget
	}
	keepTab := false
	defer func() {
		if keepTab {
			return
		}
		params := map[string]any{"targetId": id}
		if _, err := browser("Target.closeTarget", params); err == nil {
			return
		}
		// The original context can expire during navigation. Only reconnect
		// to the same browser UUID and close the target this handoff created.
		cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if call, done, err := chatGPTCDP(cleanup, chatGPTPageTarget{Socket: u.String()}); err == nil {
			defer done()
			_, _ = call("Target.closeTarget", params)
		}
	}()
	page, closePage, err := chatGPTCDP(ctx, chatGPTPageTarget{Socket: "ws://" + addr + "/devtools/page/" + url.PathEscape(id)})
	if err != nil {
		return errGPTCredentialTarget
	}
	defer closePage()
	current, err := waitGPTSessionValue(ctx, page, `location.href === 'chrome://version/' && document.getElementById('profile_path')?.textContent || null`, true)
	path, _ := current["value"].(string)
	if err != nil || !filepath.IsAbs(path) || !sameGPTDirectory(profileDir, filepath.Dir(path)) {
		return errGPTCredentialTarget
	}
	extensions, listErr := browser(cdpMethodExtensionsGet, nil)
	extensionsList := extensions["extensions"]
	if listErr != nil {
		// Older engines load unpacked extensions at launch and expose their
		// verified paths through the built-in extensions manager.
		extensionsList, err = readBrowserExtensionPaths(ctx, page)
		if err != nil {
			return err
		}
	}
	if _, ok := extensionsList.([]any); !ok {
		return errGPTCredentialTarget
	}
	extID := gptExtensionAt(extensionsList, extensionDir)
	if extID != "" && checkExtension != nil {
		matches, err := checkExtension(extID)
		if err != nil {
			return err
		}
		if !matches {
			extID = ""
		}
	}
	if extID == "" {
		// Disabling or unloading an extension clears its in-memory storage.
		if allowUnloaded {
			return nil
		}
		// Login GPT, email setup, Outlook, and rebind all write through this
		// handoff. Chrome 150 may omit --load-extension plugins from
		// Extensions.getExtensions until they have been opened.
		if id, err := loadUnpackedGPTExtension(browser, extensionDir); err == nil {
			extID = id
		}
	}
	if extID == "" {
		return errGPTCredentialTarget
	}
	extensionRoot := "chrome-extension://" + extID + "/"
	handoff := extensionRoot + pagePath
	if err := navigateGPTSession(page, handoff); err != nil {
		return err
	}
	// Tie the command to this exact extension document. A navigation
	// between inspection and delivery invalidates objectId.
	expr := fmt.Sprintf(`location.href === %q && document.readyState !== 'loading' && globalThis.chrome?.runtime?.id === %q && chrome.storage?.session || null`, handoff, extID)
	if pagePath == gptRequestPage {
		expr = fmt.Sprintf(`document.readyState !== 'loading' && globalThis.chrome?.runtime?.id === %q && String(location.pathname).toLowerCase().endsWith('/accounts.html') && chrome.storage?.session || null`, extID)
	}
	storage, err := waitGPTSessionValue(ctx, page, expr, false)
	objectID, _ := storage["objectId"].(string)
	if err != nil || objectID == "" {
		return errGPTCredentialTarget
	}
	err = apply(page, objectID, extensionRoot)
	if activateOnSuccess && (err == nil || errors.Is(err, errGPTLoginBusy)) {
		keepTab = true // Keep the login or its explanation that the instance is busy.
		_, _ = browser("Target.activateTarget", map[string]any{"targetId": id})
	}
	return err
}

func callExtensionHandoff(page gptSessionCall, objectID, command string, args []map[string]any) bool {
	return extensionHandoffValue(page, objectID, command, args) == true
}

func extensionHandoffValue(page gptSessionCall, objectID, command string, args []map[string]any) any {
	result, err := page("Runtime.callFunctionOn", map[string]any{
		"objectId": objectID, "functionDeclaration": command,
		"arguments": args, "awaitPromise": true, "returnByValue": true,
	})
	if err != nil {
		return nil
	}
	ret, _ := result["result"].(map[string]any)
	return ret["value"]
}

func readBrowserExtensionPaths(ctx context.Context, page gptSessionCall) (any, error) {
	if err := navigateGPTSession(page, "chrome://extensions/"); err != nil {
		return nil, err
	}
	list, err := waitGPTSessionValue(ctx, page, `(async () => {
		if (location.href !== 'chrome://extensions/' || !chrome.developerPrivate) return null
		const items = await chrome.developerPrivate.getExtensionsInfo({includeDisabled: false})
		return items.map(({id, path}) => ({id, path}))
	})()`, true)
	return list["value"], err
}

func navigateGPTSession(page gptSessionCall, address string) error {
	result, err := page("Page.navigate", map[string]any{"url": address})
	if err != nil || result["errorText"] != nil {
		return errGPTCredentialTarget
	}
	return nil
}

func waitGPTSessionValue(ctx context.Context, page gptSessionCall, expression string, byValue bool) (map[string]any, error) {
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for ctx.Err() == nil {
		response, err := page("Runtime.evaluate", map[string]any{"expression": expression, "returnByValue": byValue, "awaitPromise": true})
		value, _ := response["result"].(map[string]any)
		if err == nil && value != nil && (value["value"] != nil || value["objectId"] != nil) {
			return value, nil
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
	return nil, errGPTCredentialTarget
}
