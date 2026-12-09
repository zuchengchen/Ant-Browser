async ([address, email]) => {
  const origin = 'https://platform.openai.com'
  const here = new URL(location.href)
  const onPage = () => window === window.top && location.href === address
  const expected = typeof email === 'string' ? email.trim().toLowerCase() : ''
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
  const identified = () => {
    const emails = new Set((document.body?.innerText || '').split(/[\s<>]+/u)
      .map(value => value.trim().toLowerCase()).filter(value => exactEmail.test(value)))
    if (!emails.has(expected)) return false
    for (const value of emails) {
      if (value === expected) continue
      if (value.endsWith('@openai.com') && !expected.endsWith('@openai.com')) continue
      return false
    }
    return true
  }

  let manual = false
  const stopOnInput = event => { if (event.isTrusted) manual = true }
  for (const event of ['pointerdown', 'keydown', 'paste', 'input']) window.addEventListener(event, stopOnInput, true)
  try {
    let previous
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (manual || !onPage()) return onPage() ? 'manual' : 'submitted'
      if (document.readyState !== 'loading' && identified() &&
          !shown('input[type="password"],input[type="email"]').length) {
        const controls = shown('button,a,[role="button"],input[type="submit"]').filter(el => enabled(el) && !otherAccount.test(caption(el)))
        const withEmail = controls.filter(el => caption(el).toLowerCase().includes(expected))
        const named = controls.filter(el => loginCaption.test(firstLine(caption(el))))
        const button = withEmail.length === 1 ? withEmail[0] : named.length === 1 ? named[0] : null
        if (button && button === previous) {
          const {x, y, width, height} = button.getBoundingClientRect()
          const hit = document.elementFromPoint(x + width / 2, y + height / 2)
          if (hit && button.contains(hit)) {
            button.click()
            const wait = Date.now() + 4500
            while (onPage() && Date.now() < wait) await pause()
            return onPage() ? 'manual' : 'submitted'
          }
        }
        previous = button
      }
      await pause()
    }
    return 'manual'
  } finally {
    for (const event of ['pointerdown', 'keydown', 'paste', 'input']) window.removeEventListener(event, stopOnInput, true)
  }
}
