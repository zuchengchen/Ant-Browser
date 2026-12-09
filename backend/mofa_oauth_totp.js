async ([address, secret]) => {
  const origin = 'https://auth.openai.com'
  const here = new URL(location.href)
  const onPage = () => window === window.top && location.href === address
  if (!onPage() || here.origin !== origin || here.username || here.password ||
      !/^\/mfa-challenge(?:\/|$)/.test(here.pathname) || globalThis.navigator?.userActivation?.hasBeenActive ||
      typeof secret !== 'string' || !secret) return 'manual'
  const pause = () => new Promise(resolve => setTimeout(resolve, 250))
  const visible = element => {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]') ||
        !element.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return false
    const {width, height} = element.getBoundingClientRect()
    return width > 2 && height > 2
  }
  const enabled = element => !element.matches(':disabled') && !element.closest('[aria-disabled="true"]')
  const shown = selector => Array.from(document.querySelectorAll(selector)).filter(visible)
  const authenticator = /authenticator (?:app|code)|authentication app|身份验证器|身份驗證器|验证器应用|驗證器應用/i
  const text = document.title + '\n' + (document.body?.innerText || '')
  if (/just a moment|security verification|verify (?:that )?you are human|人机验证|人機驗證/i.test(text) ||
      shown('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]').length) return 'manual'
  if (!authenticator.test(text) && !/\/mfa\/totp(?:\/|$)/i.test(here.pathname) && !/\/mfa-challenge/i.test(here.pathname)) return 'manual'

  const totp = async () => {
    const data = []
    let buffer = 0, bits = 0
    for (const c of secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase()) {
      const digit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)
      if (digit < 0) return ''
      buffer = (buffer << 5) | digit
      bits += 5
      if (bits >= 8) {
        bits -= 8
        data.push((buffer >>> bits) & 255)
      }
    }
    if (!data.length || !globalThis.crypto?.subtle) return ''
    const key = await crypto.subtle.importKey('raw', new Uint8Array(data), {name: 'HMAC', hash: 'SHA-1'}, false, ['sign'])
    const counter = new DataView(new ArrayBuffer(8))
    const step = Math.floor(Date.now() / 30000)
    counter.setBigUint64(0, BigInt(step))
    const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter))
    const offset = digest.getUint8(digest.byteLength - 1) & 15
    return String((digest.getUint32(offset) & 0x7fffffff) % 1000000).padStart(6, '0')
  }

  const code = await totp()
  if (!/^\d{6}$/.test(code)) return 'manual'
  const write = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertReplacementText', data: value}))
    input.dispatchEvent(new Event('change', {bubbles: true}))
  }
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (!onPage()) return 'submitted'
    const inputs = shown('input')
    const slots = inputs.filter(el => el.maxLength === 1)
    const field = document.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"], input[inputmode="numeric"]')
    const buttons = shown('button,input[type="submit"]').filter(el => {
      const label = el.tagName === 'INPUT' ? el.value : el.innerText || el.getAttribute('aria-label') || ''
      return /^(?:Continue|Confirm|Verify|Submit|继续|確認|确认|验证)$/i.test(label.trim()) && enabled(el)
    })
    if (slots.length >= 6) {
      for (let i = 0; i < 6; i++) write(slots[i], code[i])
    } else if (field && visible(field) && enabled(field) && !field.readOnly) {
      write(field, code)
    } else {
      await pause()
      continue
    }
    const button = buttons[0]
    if (button) button.click()
    const wait = Date.now() + 4500
    while (onPage() && Date.now() < wait) await pause()
    return onPage() ? 'manual' : 'submitted'
  }
  return 'manual'
}
