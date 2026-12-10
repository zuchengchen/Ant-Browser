async ([address, email, password]) => {
  const origin = 'https://platform.openai.com'
  const here = new URL(location.href)
  const expected = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const storedPassword = typeof password === 'string' ? password : ''
  const onLogin = () => {
    const now = new URL(location.href)
    return now.origin === origin && !now.username && !now.password &&
      (now.pathname === '/login' || now.pathname === '/login/') &&
      (window === window.top || window.parent === window.top)
  }
  if (!onLogin() || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(expected)) return 'manual'
  if (here.searchParams.has('next')) {
    const next = here.searchParams.get('next')
    try {
      const dest = new URL(next, origin)
      if (dest.origin !== origin || dest.username || dest.password) return 'manual'
    } catch {
      return 'manual'
    }
  }
  const pause = () => new Promise(resolve => setTimeout(resolve, 250))
  const visible = element => {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]') ||
        !element.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return false
    const {width, height} = element.getBoundingClientRect()
    return width > 2 && height > 2
  }
  const enabled = element => !element.matches(':disabled') && !element.closest('[aria-disabled="true"]')
  const collect = (root, selector) => {
    const found = []
    const visit = node => {
      if (!node?.querySelectorAll) return
      found.push(...node.querySelectorAll(selector))
      for (const el of node.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot)
    }
    visit(root)
    return found.filter(visible)
  }
  const shown = selector => collect(document, selector)
  const caption = element => {
    const label = element.tagName === 'INPUT' ? element.value : element.innerText || element.getAttribute('aria-label') || ''
    return label.trim()
  }
  const firstLine = text => text.split('\n')[0].trim()
  const exactEmail = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u
  const otherAccount = /(?:another|different|other) account|其他(?:账户|账号|帳戶|帳號)|换个账号|更換帳號/i
  const loginCaption = /^(?:Log in|Sign in|Next|Continue(?: with (?:ChatGPT|e-?mail))?|使用邮箱(?:继续|繼續)?|下一步|登录|登入|登錄|繼續|继续)$/i
  const serviceEmail = value => value.endsWith('@openai.com') && !expected.endsWith('@openai.com')
  const pageEmails = () => new Set((document.body?.innerText || '').split(/[\s<>]+/u)
    .map(value => value.trim().toLowerCase()).filter(value => exactEmail.test(value)))
  const hasExpected = () => pageEmails().has(expected)
  const hasOtherUser = () => [...pageEmails()].some(value => value !== expected && !serviceEmail(value))
  const writeValue = (input, value, inputType = 'insertReplacementText') => {
    input.focus()
    try { input.select() } catch { /* some password widgets reject select() */ }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    try { input._valueTracker?.setValue('') } catch { /* page-world React tracker */ }
    setter ? setter.call(input, value) : (input.value = value)
    input.dispatchEvent(new InputEvent('input', {bubbles: true, composed: true, inputType, data: value}))
    input.dispatchEvent(new Event('change', {bubbles: true}))
  }
  const hitTest = button => {
    const {x, y, width, height} = button.getBoundingClientRect()
    const hit = document.elementFromPoint(x + width / 2, y + height / 2)
    return hit && button.contains(hit)
  }
  const waitLeave = async () => {
    const wait = Date.now() + 8000
    while (onLogin() && Date.now() < wait) await pause()
    return onLogin() ? '' : 'submitted'
  }
  const clickControl = async button => {
    if (!enabled(button) || !hitTest(button)) return null
    button.click()
    return await waitLeave()
  }
  const controls = () => shown('button,a,[role="button"],input[type="submit"]').filter(el => enabled(el))
  const sessionButton = () => {
    const buttons = controls().filter(el => !otherAccount.test(caption(el)))
    const withEmail = buttons.filter(el => caption(el).toLowerCase().includes(expected))
    const named = buttons.filter(el => loginCaption.test(firstLine(caption(el))))
    return withEmail.length === 1 ? withEmail[0] : named.length === 1 ? named[0] : null
  }
  const passwordField = () => shown('input').find(el => el.type === 'password' && enabled(el) && !el.readOnly &&
    !(el.autocomplete || '').split(/\s+/).includes('new-password'))
  const emailField = () => {
    const labelled = el => {
      const auto = (el.autocomplete || '').toLowerCase()
      const name = (el.name || '').toLowerCase()
      const label = `${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`.toLowerCase()
      const ids = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean)
      const named = ids.map(id => document.getElementById(id)?.innerText || '').join(' ').toLowerCase()
      return name === 'email' || name === 'username' || /(^|\s)(email|username)(\s|$)/.test(auto) ||
        /e-?mail|user ?name|用户名|邮箱|郵箱/.test(label + ' ' + named)
    }
    const inputs = shown('input,textarea')
    return inputs.find(el => enabled(el) && !el.readOnly && el.type !== 'password' &&
      (el.type === 'email' || el.inputMode === 'email' || labelled(el)))
      || inputs.filter(el => enabled(el) && !el.readOnly && (!el.type || el.type === 'text') && !labelled(el)
        && !passwordField()).find(el => inputs.filter(other => other.type !== 'password').length === 1)
  }
  const continueButton = () => {
    const buttons = controls().filter(el => !otherAccount.test(caption(el)) && loginCaption.test(firstLine(caption(el))))
    if (buttons.length === 1) return buttons[0]
    const submit = buttons.filter(el => el.tagName === 'BUTTON' && (el.type === 'submit' || el.type === ''))
    return submit.length === 1 ? submit[0] : null
  }
  const submitContinue = async (form, button) => {
    const until = Date.now() + 2500
    while (Date.now() < until && !enabled(button)) await pause()
    if (!onLogin()) return 'submitted'
    if (!enabled(button)) return null
    button.focus()
    button.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, composed: true}))
    button.dispatchEvent(new MouseEvent('mousedown', {bubbles: true, cancelable: true}))
    button.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, cancelable: true, composed: true}))
    button.dispatchEvent(new MouseEvent('mouseup', {bubbles: true, cancelable: true}))
    button.click()
    if (typeof form?.requestSubmit === 'function') {
      try { form.requestSubmit(button) } catch { /* navigation may already have started */ }
    }
    return await waitLeave()
  }

  let manual = false, writtenEmail, writtenPassword
  const stopOnInput = event => { if (event.isTrusted && (event.type === 'pointerdown' || event.type === 'keydown')) manual = true }
  for (const event of ['pointerdown', 'keydown']) window.addEventListener(event, stopOnInput, true)
  try {
    let previous
    const deadline = Date.now() + 40_000
    while (Date.now() < deadline) {
      if (manual || !onLogin()) return onLogin() ? 'manual' : 'submitted'
      if (document.readyState !== 'loading') {
        const mail = emailField()
        const field = passwordField()
        const session = !mail && !hasOtherUser() && hasExpected() ? sessionButton() : null
        if (mail && mail.value.trim().toLowerCase() !== expected) {
          if (!writtenEmail) {
            writtenEmail = mail
            writeValue(mail, expected, 'insertText')
            mail.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true}))
            if (!onLogin()) return 'submitted'
          }
        } else if (field && storedPassword && !hasOtherUser()) {
          if (!writtenPassword) {
            writtenPassword = field
            writeValue(field, storedPassword, 'insertReplacementText', true)
            if (!onLogin()) return 'submitted'
          } else {
            const button = continueButton()
            if (button && button === previous) {
              const left = await submitContinue(field.form, button)
              if (left === 'submitted') return left
            }
            previous = button
          }
        } else if (mail && mail.value.trim().toLowerCase() === expected) {
          const button = continueButton()
          if (button && button === previous) {
            const left = await submitContinue(mail.form, button)
            if (left === 'submitted') return left
          }
          previous = button
        } else if (session) {
          if (session === previous) {
            const left = await clickControl(session)
            if (left) return left
          }
          previous = session
        } else if (!mail && !hasExpected() && !field) {
          const switcher = hasOtherUser() ? controls().filter(el => otherAccount.test(caption(el))) : []
          const start = switcher.length === 1 ? switcher[0] : hasOtherUser() ? null : sessionButton()
          if (start && start === previous) {
            const left = await clickControl(start)
            if (left) return left
          }
          previous = start
        }
      }
      await pause()
    }
    return 'manual'
  } finally {
    for (const event of ['pointerdown', 'keydown', 'paste', 'input']) window.removeEventListener(event, stopOnInput, true)
  }
}
