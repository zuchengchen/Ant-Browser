async ([address, email, password]) => {
  const origin = 'https://platform.openai.com'
  const here = new URL(location.href)
  const onPage = () => window === window.top && location.href === address
  const expected = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const storedPassword = typeof password === 'string' ? password : ''
  if (!onPage() || here.origin !== origin || here.username || here.password ||
      (here.pathname !== '/login' && here.pathname !== '/login/') ||
      !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(expected)) return 'manual'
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
  const shown = selector => Array.from(document.querySelectorAll(selector)).filter(visible)
  const caption = element => {
    const label = element.tagName === 'INPUT' ? element.value : element.innerText || element.getAttribute('aria-label') || ''
    return label.trim()
  }
  const firstLine = text => text.split('\n')[0].trim()
  const exactEmail = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u
  const otherAccount = /(?:another|different|other) account|其他(?:账户|账号|帳戶|帳號)|换个账号|更換帳號/i
  const loginCaption = /^(?:Log in|Continue|Sign in|Continue with ChatGPT|登录|登入|登錄|繼續|继续)$/i
  const serviceEmail = value => value.endsWith('@openai.com') && !expected.endsWith('@openai.com')
  const pageEmails = () => new Set((document.body?.innerText || '').split(/[\s<>]+/u)
    .map(value => value.trim().toLowerCase()).filter(value => exactEmail.test(value)))
  const hasExpected = () => pageEmails().has(expected)
  const hasOtherUser = () => [...pageEmails()].some(value => value !== expected && !serviceEmail(value))
  const writePassword = (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter ? setter.call(input, value) : (input.value = value)
    input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertReplacementText', data: value}))
    input.dispatchEvent(new Event('change', {bubbles: true}))
  }
  const hitTest = button => {
    const {x, y, width, height} = button.getBoundingClientRect()
    const hit = document.elementFromPoint(x + width / 2, y + height / 2)
    return hit && button.contains(hit)
  }
  const waitLeave = async () => {
    const wait = Date.now() + 4500
    while (onPage() && Date.now() < wait) await pause()
    return onPage() ? 'manual' : 'submitted'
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
  const continueButton = () => {
    const buttons = controls().filter(el => !otherAccount.test(caption(el)) && loginCaption.test(firstLine(caption(el))))
    return buttons.length === 1 ? buttons[0] : null
  }

  let manual = false, written
  const stopOnInput = event => { if (event.isTrusted) manual = true }
  for (const event of ['pointerdown', 'keydown', 'paste', 'input']) window.addEventListener(event, stopOnInput, true)
  try {
    let previous
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (manual || !onPage()) return onPage() ? 'manual' : 'submitted'
      if (document.readyState !== 'loading') {
        const field = passwordField()
        const session = !hasOtherUser() && hasExpected() ? sessionButton() : null
        if (field && storedPassword && !hasOtherUser()) {
          if (!written) {
            written = field
            writePassword(field, storedPassword)
            if (!onPage()) return 'submitted'
          } else {
            const button = continueButton()
            if (button) {
              const until = Date.now() + 2500
              while (Date.now() < until && !enabled(button)) await pause()
              if (!onPage()) return 'submitted'
              if (enabled(button)) {
                button.click()
                if (typeof field.form?.requestSubmit === 'function') {
                  try { field.form.requestSubmit(button) } catch { /* navigation may already have started */ }
                }
                return await waitLeave()
              }
            }
          }
        } else if (session) {
          if (session === previous) {
            const left = await clickControl(session)
            if (left) return left
          }
          previous = session
        } else if (!hasExpected() && !field) {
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
