([address, allowReload, transient, click]) => {
  const page = new URL(address)
  if (window !== window.top || location.href !== page.href || page.origin !== 'https://auth.openai.com' ||
      page.username || page.password || !document.body) return false
  const visible = element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    !element.closest('[hidden],[inert],[aria-hidden="true"]') && element.getClientRects().length > 0
  const text = document.body.innerText.trim().split(/\n+/).map(line => line.trim())
  if (document.querySelector('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]') ||
      /just a moment|verify (?:that )?you are human|security verification|验证码|人机验证/i.test(document.title + '\n' + text.join('\n'))) return false
  if (page.pathname === '/choose-an-account') {
    if (click || [...document.querySelectorAll('input:not([type="hidden"]),select,textarea,[contenteditable="true"],button[name="session_id"]')].some(visible)) return false
    // Diagnostics may be collapsed. Only report an expired flow, never click
    // Try again or reload the document that lost its sign-in session.
    const message = text.join('\n')
    const code = message.match(/^error_code\s*:\s*(\S+)$/im)
    if (code) return code[1] === 'invalid_state' ? 'session_ended' : false
    if (/^Session ended\s+Your sign-in session is no longer valid\.\s+Please start over to continue\.$/im.test(message)) return 'session_ended'
  }
  if (page.pathname === '/log-in/password') {
    if (!text.some(line => /^(?:(?:operation|request) timed out\.?|操作超时[。]?|请求超时[。]?)$/i.test(line))) return false
    if ([...document.querySelectorAll('input:not([type="hidden"]),textarea,[contenteditable="true"]')].some(visible)) return false
    const controls = [...document.querySelectorAll('button,a,[role="button"]')].filter(element =>
      visible(element) && /^(?:Try again|重试|再试一次)$/i.test(element.innerText.trim()))
    const [button] = controls
    if (controls.length !== 1 || button.tagName !== 'BUTTON' || button.form || button.closest('form,[aria-disabled="true"]') || button.disabled) return false
    const { x, y, width, height } = button.getBoundingClientRect()
    if (!button.contains(document.elementFromPoint(x + width / 2, y + height / 2))) return false
    if (click) button.click()
    return 'retry_password'
  }
  if (click || !allowReload || navigator.userActivation?.hasBeenActive) return false
  if ([...document.querySelectorAll('form,button,a[href],input,select,textarea,[role="button"],[contenteditable="true"]')].some(visible)) return false
  return transient || !text.join('').trim() || text.some(line => /^(?:Loading(?:\.{3}|…)?|(?:operation|request) timed out\.?|加载中(?:…)?|请求超时[。]?)$/i.test(line))
}
