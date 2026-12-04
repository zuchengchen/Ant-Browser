// Runs in the top-level Microsoft recovery-email prompt, in the extension's isolated world.
(async () => {
  const onRecoveryPage = () => window === window.top && location.origin === 'https://account.live.com' &&
    location.pathname === '/interrupt/credentialaction'
  if (!onRecoveryPage()) return

  // This top-level tab is one Outlook login attempt. A full-page retry must also yield to the user.
  try {
    if (sessionStorage.getItem(outlookRecoveryHandledKey) === '1') return
  } catch { /* Filling the address can still work when the site cannot store a submit marker. */ }

  const settings = {}
  const addEmail = /^(?:add (?:an )?e-?mail(?: address)?|添加(?:电子邮件|電子郵件|(?:电子)?邮箱|(?:電子)?郵箱|電郵)(?:地址)?)$/i
  const emailLabel = /^(?:e-?mail(?: address)?|(?:电子邮件|電子郵件|(?:电子)?邮箱|(?:電子)?郵箱|電郵)(?:地址)?)$/i
  const nextLabel = /^(?:next|下一步)$/i
  const invitation = 'form[data-testid="messagePageViewForm"]'
  const headingSelector = 'h1[data-testid="title"]'
  const listeners = new AbortController()
  const fillEvents = new WeakSet()
  let loginRecoveryEmail
  let settingsReady = false
  let opened = false
  let filled = null
  let renderFrame = 0

  const visible = outlookRecoveryVisible

  function stop() {
    observer.disconnect()
    listeners.abort()
    cancelAnimationFrame(renderFrame)
    if (chrome.runtime?.id) {
      chrome.storage.onChanged.removeListener(settingsChanged)
      chrome.runtime.onMessage.removeListener(receiveLoginPreference)
    }
  }

  function handOff() {
    stop()
    try {
      if (sessionStorage.getItem(outlookRecoveryHandledKey) === '1') return false
      sessionStorage.setItem(outlookRecoveryHandledKey, '1')
      return true
    } catch {
      return false
    }
  }

  function primaryButton(form, caption) {
    const buttons = [...document.querySelectorAll('[data-testid="primaryButton"]')]
      .filter(node => (node.form === form || form.contains(node)) && visible(node))
    if (buttons.length !== 1) return
    const [button] = buttons
    if (button instanceof HTMLButtonElement && button.form === form && form.contains(button) &&
        !button.matches(':disabled') && !button.closest('[aria-disabled="true"]') &&
        caption.test(button.innerText.trim())) return button
  }

  function recoveryNextButton(form) {
    const button = primaryButton(form, nextLabel)
    if (!button?.matches('[type="submit"]')) return
    const target = button.getAttribute('formtarget') ?? form.getAttribute('target') ?? document.querySelector('base[target]')?.target
    const action = button.hasAttribute('formaction') ? button.formAction : form.action
    if ((!target || ['_top', '_self'].includes(target.toLowerCase())) && action.startsWith(location.origin + '/')) return button
  }

  function currentPrompt() {
    const headings = [...document.querySelectorAll(headingSelector)].filter(visible)
    if (headings.length !== 1) return
    const [heading] = headings
    const form = heading.closest('form')
    if (!form) return
    const editable = 'input:not([type="submit"]):not([type="button"]), textarea, select, [contenteditable="true"]'
    const fields = [...form.querySelectorAll(editable)].filter(visible)
    if (form.matches(invitation)) {
      if (!fields.length) return { form }
      return
    }
    if (!addEmail.test(heading.innerText.trim()) || fields.length !== 1) return
    const [field] = fields
    if (!(field instanceof HTMLInputElement) || field.form !== form || !['text', 'email'].includes(field.type) ||
        !['', 'on', 'off', 'email'].includes(field.autocomplete)) return
    if ([...field.labels].some(label => form.contains(label) && visible(label) && emailLabel.test(label.innerText.trim()))) {
      return { form, field }
    }
  }

  function hasError(field) {
    function visibleMessage(node) {
      return node && visible(node) && ((node.innerText ?? node.textContent).trim() || node.getAttribute('aria-label')?.trim())
    }
    if ([...document.querySelectorAll('[role="alert"]')].some(visibleMessage)) return true
    const errorIds = (field?.getAttribute('aria-errormessage') || '').split(/\s+/)
    return field?.getAttribute('aria-invalid') === 'true' || errorIds.some(id => id && visibleMessage(document.getElementById(id)))
  }

  function notifyEdit(field, type) {
    const event = new Event(type, { bubbles: true, composed: type === 'input' })
    fillEvents.add(event)
    field.dispatchEvent(event)
  }

  function advance() {
    if (listeners.signal.aborted) return
    if (!chrome.runtime?.id || !onRecoveryPage()) return stop()
    if (document.readyState === 'loading') return
    const prompt = currentPrompt()
    // React can reuse an input for a code challenge. Confirm its purpose before reading its value.
    if (filled && (prompt?.form !== filled.form || prompt?.field !== filled.field)) return handOff()
    if (!prompt) return
    const { form, field } = prompt
    if (hasError(field)) return handOff()
    if (!field) {
      const button = primaryButton(form, addEmail)
      if (!opened && button) {
        opened = true
        button.click()
      }
      return
    }
    if (field.matches(':disabled') || field.readOnly || field.closest('[aria-disabled="true"]')) return
    if (!filled) {
      if (field.value) return handOff()
      filled = { field, form, rendered: false }
      // React needs the native setter and input events before it can enable or replace Next.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, outlookRecoveryEmail)
      notifyEdit(field, 'input')
      if (listeners.signal.aborted) return
      const afterInput = onRecoveryPage() && currentPrompt()
      if (afterInput?.form !== form || afterInput?.field !== field || hasError(field) || field.value !== outlookRecoveryEmail) return handOff()
      notifyEdit(field, 'change')
      if (listeners.signal.aborted) return
      renderFrame = requestAnimationFrame(() => {
        filled.rendered = true
        advance()
      })
      return
    }
    if (field.value !== outlookRecoveryEmail) return handOff()
    // An options save or a browser restart can wake several tabs. Only the active form sends its address.
    if (!settingsReady || !shouldAutoClickRecoveryNext(settings, loginRecoveryEmail) ||
        !filled.rendered || document.hidden || !document.hasFocus() ||
        !field.validity.valid) return
    const button = recoveryNextButton(form)
    if (button && handOff()) {
      noteOutlookRecoveryNext()
      button.click()
    }
  }

  function userAction(event) {
    if (fillEvents.has(event)) return
    let form = event.target.form
    let clicked
    if (event.type === 'click') {
      clicked = event.target.closest?.('button, input[type="submit"], input[type="image"]')
      form = clicked?.form
    } else if (event.type === 'submit') {
      clicked = event.submitter
      form = event.target
    } else if (event.type === 'keydown') {
      if (event.key !== 'Enter') return
    }
    if (!form) return
    if (form.matches(invitation)) {
      opened = true
      return
    }
    if (clicked && event.isTrusted && filled?.form === form && clicked === recoveryNextButton(form) &&
        currentPrompt()?.field === filled.field && !hasError(filled.field) &&
        filled.field.value === outlookRecoveryEmail && filled.field.validity.valid) noteOutlookRecoveryNext()
    const heading = form.querySelector(headingSelector)
    if (form === filled?.form || (heading && addEmail.test(heading.innerText.trim()))) handOff()
  }

  function settingsChanged(changes, area) {
    if (area !== 'local' || !outlookRecoverySettingKeys.some(key => key in changes)) return
    for (const key of outlookRecoverySettingKeys) {
      if (key in changes) settings[key] = changes[key].newValue
    }
    advance()
  }

  function receiveLoginPreference(message, sender, reply) {
    const workerURL = chrome.runtime.getURL(chrome.runtime.getManifest().background.service_worker)
    if (message?.type !== 'outlook-login-recovery-next' || message.email !== outlookRecoveryEmail ||
        sender.id !== chrome.runtime.id || sender.tab || sender.url !== workerURL ||
        !onRecoveryPage()) return
    loginRecoveryEmail = message.email
    reply(true)
    advance()
  }

  // Microsoft replaces the two forms asynchronously at the same URL.
  const observer = new MutationObserver(advance)
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true })
  const capture = { capture: true, signal: listeners.signal }
  for (const type of ['DOMContentLoaded', 'animationend', 'transitionend', 'visibilitychange']) document.addEventListener(type, advance, capture)
  window.addEventListener('focus', advance, capture)
  window.navigation?.addEventListener('currententrychange', advance, { signal: listeners.signal })
  for (const type of ['click', 'submit', 'input', 'change', 'keydown']) document.addEventListener(type, userAction, capture)
  chrome.storage.onChanged.addListener(settingsChanged)
  chrome.runtime.onMessage.addListener(receiveLoginPreference)
  advance()
  const stored = await chrome.storage.local.get(outlookRecoverySettingKeys)
  for (const key of outlookRecoverySettingKeys) {
    if (!(key in settings)) settings[key] = stored[key]
  }
  settingsReady = true
  advance()
})().catch(() => {})
