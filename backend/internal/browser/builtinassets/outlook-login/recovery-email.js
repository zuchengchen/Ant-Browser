// Runs in the top-level Microsoft recovery-email prompt, in the extension's isolated world.
(async () => {
  const onRecoveryPage = () => window === window.top && location.origin === 'https://account.live.com' &&
    location.pathname === '/interrupt/credentialaction'
  if (!onRecoveryPage()) return

  const { recoveryEmail } = await chrome.storage.local.get('recoveryEmail')
  const address = typeof recoveryEmail === 'string' ? recoveryEmail.trim() : ''
  const validator = document.createElement('input')
  validator.type = 'email'
  validator.value = address
  if (!address || address.length > 254 || validator.value !== address || !validator.validity.valid) return

  const addEmail = /^(?:add (?:an )?e-?mail(?: address)?|添加(?:电子邮件|電子郵件|(?:电子)?邮箱|(?:電子)?郵箱|電郵)(?:地址)?)$/i
  const emailLabel = /^(?:e-?mail(?: address)?|(?:电子邮件|電子郵件|(?:电子)?邮箱|(?:電子)?郵箱|電郵)(?:地址)?)$/i
  let clicked = false

  function visible(element) {
    if (element.closest('[hidden], [inert], [aria-hidden="true"]') ||
        !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function stop() {
    observer.disconnect()
    document.removeEventListener('animationend', advance, true)
    document.removeEventListener('transitionend', advance, true)
  }

  function advance() {
    if (!onRecoveryPage()) return stop()
    const headings = [...document.querySelectorAll('h1[data-testid="title"]')].filter(visible)
    if (headings.length !== 1) return
    const [heading] = headings
    const form = heading.closest('form')
    if (!form) return
    if ([...form.querySelectorAll('[role="alert"]')].some(node => visible(node) && node.textContent.trim())) return stop()
    const editable = 'input:not([type="submit"]):not([type="button"]), textarea, select, [contenteditable="true"]'
    const fields = [...form.querySelectorAll(editable)].filter(visible)

    if (form.matches('[data-testid="messagePageViewForm"]')) {
      if (clicked || fields.length) return
      const buttons = [...form.querySelectorAll('button[data-testid="primaryButton"]')].filter(visible)
      if (buttons.length !== 1) return
      const [button] = buttons
      if (button.form !== form || button.matches(':disabled') || button.getAttribute('aria-disabled') === 'true' ||
          !addEmail.test(button.innerText.trim())) return
      // This button opens the address-entry view. Its confirmation button belongs to a different form.
      clicked = true
      button.click()
      return
    }

    if (!addEmail.test(heading.innerText.trim()) || fields.length !== 1) return
    const [field] = fields
    if (!(field instanceof HTMLInputElement) || field.form !== form || !['text', 'email'].includes(field.type) ||
        !['', 'on', 'off', 'email'].includes(field.autocomplete) || field.matches(':disabled') || field.readOnly ||
        ![...field.labels].some(label => emailLabel.test(label.innerText.trim()))) return
    stop()
    if (field.value || field.getAttribute('aria-invalid') === 'true') return
    // Use the native setter so Microsoft's controlled input receives the edit like a typed address.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, address)
    field.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }

  // Microsoft replaces the two forms asynchronously at the same URL.
  const observer = new MutationObserver(advance)
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true })
  document.addEventListener('animationend', advance, true)
  document.addEventListener('transitionend', advance, true)
  advance()
})().catch(() => {})
