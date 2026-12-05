const outlookRecoveryHandledKey = 'antBrowser.outlookRecoveryHandled'

function outlookRecoveryVisible(element) {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') ||
      !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function noteOutlookRecoveryNext() {
  void chrome.runtime.sendMessage({ type: 'outlook-recovery-submitted' }).catch(() => {})
}

// The interrupt URL can serve either an error page or an active verification step.
(() => {
  if (window !== window.top || location.origin !== 'https://account.live.com' ||
      location.pathname !== '/interrupt/credentialaction') return

  const errorTitle = /^something went wrong\.?$/i
  const errorActions = new Set([
    'try again', 'retry', 'refresh', 'refresh page', 'reload', 'reload page', 'go back', 'back',
    'ok', 'cancel', 'close', 'dismiss', 'details', 'more details', 'technical details', 'view details',
    'show details', 'view technical details', 'copy details', 'troubleshooting details',
    'more information', 'learn more', 'help', 'contact support',
    'terms of use', 'terms of service', 'privacy', 'privacy statement', 'privacy policy', 'privacy & cookies',
  ])
  const pendingVerification = /enter (?:.{0,24} )?code|(?:verify|confirm) (?:your identity|it['’]s you)|approve (?:.{0,24} )?(?:sign.in|request)|check your authenticator|[输輸]入.{0,8}[验驗][证證][码碼]|[确確][认認].{0,8}(?:身份|身分|登入)/i
  const headingSelector = 'h1, [data-testid="title"], [role="heading"], main h2, [role="dialog"] h2, [role="alertdialog"] h2'
  const actionSelector = 'button, [role="button"], input[type="submit"], input[type="button"], input[type="reset"], a[href]'
  const inputSelector = [
    'input:not([type="hidden"], [type="submit"], [type="button"], [type="reset"])',
    'textarea', 'select', 'iframe', '[contenteditable]:not([contenteditable="false"])',
    '[role="textbox"]', '[role="progressbar"]', '[aria-busy="true"]',
  ].join(', ')
  const listeners = new AbortController()
  let timer
  let requested = false
  let reportedVerification = false

  function textOf(element) {
    return (element.innerText ?? element.textContent ?? '').trim()
  }

  function actionText(action) {
    const label = action.getAttribute('aria-label')
    if (label) return label.trim()
    if (action instanceof HTMLInputElement) {
      return ['submit', 'button', 'reset'].includes(action.type) ? (action.getAttribute('value') || '').trim() : ''
    }
    return textOf(action)
  }

  function verificationStep() {
    const codes = document.querySelectorAll('input[autocomplete~="one-time-code"], input[name="otc" i], input[name="ProofConfirmation"]')
    if ([...codes].some(outlookRecoveryVisible)) return true
    const hints = document.querySelectorAll(headingSelector + ', label, [role="status"], ' + actionSelector)
    return [...hints].some(node => outlookRecoveryVisible(node) && pendingVerification.test(actionText(node)))
  }

  function outlookInterrupt() {
    if (location.origin !== 'https://account.live.com' || location.pathname !== '/interrupt/credentialaction') return false
    const redirects = new URL(location.href).searchParams.getAll('ru')
    if (redirects.length !== 1) return false
    try {
      const continuation = new URL(redirects[0])
      return !continuation.username && !continuation.password && continuation.origin === 'https://login.live.com' &&
        continuation.pathname === '/oauth20_authorize.srf'
    } catch { return false }
  }

  function terminalError() {
    if (!chrome.runtime?.id || document.readyState !== 'complete' || document.hidden || !document.hasFocus() ||
        !outlookInterrupt()) return false
    const headings = [...document.querySelectorAll(headingSelector)].filter(outlookRecoveryVisible)
    if (headings.length > 1 || (headings.length && !errorTitle.test(textOf(headings[0])))) return false
    if ([...document.querySelectorAll(inputSelector)].some(outlookRecoveryVisible)) return false
    const actions = document.querySelectorAll(actionSelector)
    for (const action of actions) {
      if (!outlookRecoveryVisible(action) || action.closest('footer, [role="contentinfo"]')) continue
      if (!errorActions.has(actionText(action).toLowerCase())) return false
    }
    const panels = 'main, [role="main"], [role="dialog"], [role="alertdialog"]'
    const surface = headings[0]?.closest(panels) ?? [...document.querySelectorAll(panels)].find(outlookRecoveryVisible) ?? document.body
    if (!surface) return false
    const text = textOf(surface)
    const firstLine = text.split('\n', 1)[0].trim()
    return (headings.length === 1 || errorTitle.test(firstLine)) && !pendingVerification.test(text)
  }

  async function returnToMail() {
    timer = undefined
    if (requested || !terminalError()) return
    requested = true
    const granted = await chrome.runtime.sendMessage({
      type: 'outlook-recovery-error-return', hasOpener: window.opener !== null,
    }).catch(() => false)
    if (granted !== true || verificationStep() || !terminalError()) return
    observer.disconnect()
    listeners.abort()
    // A sign-in or verification prompt sent back by Outlook belongs to Microsoft.
    try { sessionStorage.setItem(outlookRecoveryHandledKey, '1') } catch { /* The worker already consumed this attempt. */ }
    location.assign('https://outlook.live.com/mail/?prompt=select_account')
  }

  function observe() {
    if (!chrome.runtime?.id || document.readyState === 'loading') return
    const verifying = verificationStep()
    if (verifying && !reportedVerification) {
      void chrome.runtime.sendMessage({
        type: 'outlook-recovery-verification', hasOpener: window.opener !== null,
      }).catch(() => {})
    }
    reportedVerification = verifying
    if (verifying || !terminalError()) {
      clearTimeout(timer)
      timer = undefined
      requested = false
    } else if (!requested && timer === undefined) {
      // Allow a partially rendered Microsoft form to expose its remaining controls.
      timer = setTimeout(returnToMail, 200)
    }
  }

  const observer = new MutationObserver(observe)
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true })
  const options = { signal: listeners.signal }
  document.addEventListener('visibilitychange', observe, options)
  window.addEventListener('load', observe, options)
  window.addEventListener('focus', observe, options)
  window.navigation?.addEventListener('currententrychange', observe, options)
  observe()
})()
