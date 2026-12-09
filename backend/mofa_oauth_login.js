async ([address, email, password]) => {
  const origin = 'https://auth.openai.com'
  const here = new URL(location.href)
  const passwordPage = here.pathname === '/log-in/password'
  const storedPassword = typeof password === 'string' ? password : ''
  const onPage = () => {
    const now = new URL(location.href)
    const want = new URL(address)
    return (window === window.top || window.parent === window.top) &&
      now.origin === origin && now.pathname === want.pathname
  }
  if (!onPage() || here.origin !== origin || here.username || here.password ||
      (here.pathname !== '/log-in' && !passwordPage) ||
      (!storedPassword && globalThis.navigator?.userActivation?.hasBeenActive) ||
      typeof email !== 'string' || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(email)) return 'manual'
  const expected = email.toLowerCase()
  const loginIntents = passwordPage ? ['validate', 'password', 'login'] : ['email', 'login']
  const pause = () => new Promise(resolve => setTimeout(resolve, 250))
  const visible = element => {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]') ||
        !element.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return false
    const {width, height} = element.getBoundingClientRect()
    return width > 2 && height > 2
  }
  const enabled = element => !element.matches(':disabled') && !element.closest('[aria-disabled="true"]')
  const centerElement = element => {
    const {x, y, width, height} = element.getBoundingClientRect()
    return document.elementFromPoint(x + width / 2, y + height / 2)
  }
  const coveredByEmailLabel = (field, form, hit) => {
    const label = hit?.closest('label')
    if (!label || !Array.from(field.labels).includes(label) || label.control !== field ||
        label.closest('form') !== form || !form.contains(label) || label.isContentEditable ||
        label.closest('button,a[href],input,select,textarea,iframe,summary,[role="button"],[role="link"],[role="textbox"]')) return false
    for (let node = hit; node; node = node.parentElement) {
      if (['role', 'contenteditable', 'tabindex', 'onclick'].some(name => node.hasAttribute(name))) return false
      if (node === label) return true
      if (node.tagName !== 'DIV' && node.tagName !== 'SPAN') return false
    }
    return false
  }
  const shown = selector => Array.from(document.querySelectorAll(selector)).filter(visible)
  const needsUser = () => /just a moment|security verification|verify (?:that )?you are human|enter (?:your |the )?verification code|incorrect password|too many (?:failed )?attempts|oops, an error occurred|人机验证|人機驗證|请输入验证码|密[码碼](?:错误|錯誤)/i.test(
    document.title + '\n' + (document.body?.innerText || '')) ||
    shown('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"],input[autocomplete~="one-time-code"],input[name="otp"],input[name="code"],[aria-invalid="true"]').length > 0 ||
    shown('[role="alert"],[role="alertdialog"],[aria-live="assertive"],[data-error]:not([data-error="false"]),.error-message').some(node => node.innerText.trim())
  const loginDestination = (address, method, target) => {
    const action = new URL(address || here.href, document.baseURI)
    return action.origin === origin && !action.username && !action.password &&
      method.toLowerCase() === 'post' && (!target || target.toLowerCase() === '_self') &&
      (action.pathname === here.pathname || /^\/(?:u\/)?(?:log-in|sign-in|password)(?:\/|$)/.test(action.pathname))
  }
  const loginButton = button => {
    if (!['BUTTON', 'INPUT'].includes(button.tagName) || !visible(button)) return false
    const kind = (button.type || (button.tagName === 'BUTTON' ? 'submit' : '')).toLowerCase()
    if (kind !== 'submit' && !(passwordPage && button.tagName === 'BUTTON' && kind === 'button')) return false
    const label = (button.tagName === 'INPUT' ? button.value : button.innerText || button.getAttribute('aria-label') || '').trim().split('\n')[0].trim()
    if (!/^(?:Continue|Log in|Sign in|继续|繼續|登录|登入|登錄)$/i.test(label)) return false
    // Provider sign-in and sending an email code are separate submit intents in these forms.
    return !button.name || (button.name === 'intent' && loginIntents.includes(button.value))
  }
  const passwordIdentity = (form, inputs) => {
    const text = (form.closest('main,[role="dialog"]') || form).innerText.toLowerCase()
    let identified = text.split('\n').some(line => line.trim() === expected) || text.split(/[\s<>]+/u).includes(expected)
    for (const input of inputs) {
      if (input.type !== 'email' && !(input.type === 'text' && input.readOnly)) continue
      const value = input.value.trim().toLowerCase()
      if (!value.includes('@')) continue
      if (value !== expected) return false
      if (input.form !== form) continue
      const caption = /^(?:e-?mail(?: address)?|(?:电子邮件|電子郵件|邮箱|郵箱|電郵)(?:地址)?)[:：]?$/i
      const labels = input.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id => document.getElementById(id)) ?? Array.from(input.labels || [])
      if (input.type === 'email' || ['email', 'username'].includes(input.name) || /(?:^|\s)(?:username|email)(?:\s|$)/.test(input.autocomplete) ||
          caption.test((input.getAttribute('aria-label') || '').trim()) || labels.some(label => label && caption.test(label.innerText.trim()))) identified = true
    }
    return identified
  }
  const inspect = () => {
    const inputs = shown('input')
    const matches = inputs.filter(input => input.type === (passwordPage ? 'password' : 'email'))
    if (!matches.length) return null
    const [field] = matches, form = field.form
    if (matches.length !== 1 || !form || !form.contains(field) || field.readOnly || !enabled(field)) return 'manual'
    if (inputs.some(input => input !== field && input.form === form && !input.readOnly &&
        !['button', 'submit', 'checkbox', 'hidden'].includes(input.type) &&
        !(passwordPage && (input.type === 'email' || (input.autocomplete || '').includes('username'))))) return 'manual'
    if (passwordPage) {
      if ((field.autocomplete || '').split(/\s+/).includes('new-password')) return 'manual'
      if (!passwordIdentity(form, inputs)) return null
      if (!storedPassword && !field.matches(':autofill')) return null
    } else if (field.name !== 'email' || (field.value && field.value.trim().toLowerCase() !== expected)) return 'manual'
    const buttons = Array.from(form.elements).filter(loginButton)
    if (!buttons.length) return null
    const [button] = buttons
    const target = form.target || document.querySelector('base[target]')?.target || ''
    if (buttons.length !== 1 || button.form !== form || !form.contains(button) ||
        !loginDestination(form.action, form.method, target) ||
        !loginDestination(button.hasAttribute('formaction') ? button.formAction : form.action,
          button.getAttribute('formmethod') ?? form.method, button.getAttribute('formtarget') || target)) return 'manual'
    return {field, form, button}
  }

  let manual = false, submittingForm, submitted = false
  const stopOnInput = event => {
    if (event.isTrusted && !(event.type === 'input' && event.target?.matches?.('input:autofill'))) manual = true
  }
  const onSubmit = event => {
    if (event.target === submittingForm) submitted = true
    else manual = true
  }
  const events = ['pointerdown', 'keydown', 'paste', 'input']
  for (const event of events) window.addEventListener(event, stopOnInput, true)
  window.addEventListener('submit', onSubmit, true)
  const afterSubmit = async () => {
    const deadline = Date.now() + 4500
    while (onPage() && !manual && Date.now() < deadline && !needsUser()) await pause()
    return onPage() ? 'manual' : 'submitted'
  }
  try {
    let previous, written
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (submitted) return await afterSubmit()
      if (manual || !onPage() || needsUser()) return 'manual'
      const plan = document.readyState === 'loading' ? null : inspect()
      if (plan === 'manual') return 'manual'
      if (written && plan && plan.field !== written) return 'manual'
      if (plan && plan.field === previous?.field && plan.form === previous.form && plan.button === previous.button) {
        const {field, form, button} = plan
        const hit = centerElement(field)
        if (!passwordPage && enabled(button) && !button.contains(centerElement(button))) return 'manual'
        if (!passwordPage && !field.contains(hit)) {
          if (!coveredByEmailLabel(field, form, hit) || !enabled(button)) return 'manual'
          // A floating label covers the email field. Leave submission to the
          // user, including on sites that post automatically on an input event.
          if (!field.value) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, email)
          const current = inspect()
          if (manual || !onPage() || needsUser() || current?.field !== field || current.form !== form || current.button !== button ||
              field.value.trim().toLowerCase() !== expected || !enabled(button) || !button.contains(centerElement(button)) || !form.checkValidity()) return 'manual'
          if (!storedPassword) return 'email_ready'
          submittingForm = form
          button.click()
          return await afterSubmit()
        }
        if (!passwordPage && !field.value) {
          if (written) return 'manual'
          written = field
          submittingForm = form
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, email)
          field.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: email}))
          if (submitted || !onPage()) return await afterSubmit()
          if (!manual && !needsUser() && inspect()?.field === field) field.dispatchEvent(new Event('change', {bubbles: true}))
        } else if (passwordPage && storedPassword && !written) {
          written = field
          submittingForm = form
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, storedPassword)
          field.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertReplacementText'}))
          if (submitted || !onPage()) return await afterSubmit()
          // Continue often stays disabled until change. Keep going even if the
          // button is briefly gone from inspect() after the value is written.
          if (!manual && !needsUser()) field.dispatchEvent(new Event('change', {bubbles: true}))
        } else if (passwordPage && storedPassword) {
          const until = Date.now() + 2500
          while (Date.now() < until && (!enabled(button) || (centerElement(button) && !button.contains(centerElement(button))))) await pause()
          if (!onPage()) return 'submitted'
          if (!enabled(button)) {
            await pause()
            continue
          }
          submittingForm = form
          button.click()
          if (typeof form.requestSubmit === 'function') {
            try { form.requestSubmit(button) } catch { /* navigation may already have started */ }
          }
          return await afterSubmit()
        } else if (enabled(button) && form.checkValidity()) {
          submittingForm = form
          button.click()
          return await afterSubmit()
        }
      }
      previous = plan
      await pause()
    }
    return 'manual'
  } catch {
    return 'manual'
  } finally {
    for (const event of events) window.removeEventListener(event, stopOnInput, true)
    window.removeEventListener('submit', onSubmit, true)
  }
}
