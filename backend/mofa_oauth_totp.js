async ([address, secret, code]) => {
  const origin = 'https://auth.openai.com'
  const here = new URL(location.href)
  const onPage = () => window === window.top && location.href === address
  if (!onPage() || here.origin !== origin || here.username || here.password ||
      !/^\/mfa-challenge(?:\/|$)/.test(here.pathname)) return 'manual'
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
    return label.trim().split('\n')[0].trim()
  }
  const authenticator = /authenticator (?:app|code)|authentication app|身份验证器|身份驗證器|验证器应用|驗證器應用|check your authenticator/i
  const text = document.title + '\n' + (document.body?.innerText || '')
  if (/just a moment|security verification|verify (?:that )?you are human|人机验证|人機驗證/i.test(text) ||
      shown('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]').length) return 'manual'
  if (!authenticator.test(text) && !/^\/mfa-challenge(?:\/|$)/.test(here.pathname)) return 'manual'

  const totp = async () => {
    if (/^\d{6}$/.test(code)) return code
    if (typeof secret !== 'string' || !secret || !globalThis.crypto?.subtle) return ''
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
    if (!data.length) return ''
    const key = await crypto.subtle.importKey('raw', new Uint8Array(data), {name: 'HMAC', hash: 'SHA-1'}, false, ['sign'])
    const counter = new DataView(new ArrayBuffer(8))
    const step = Math.floor(Date.now() / 30000)
    counter.setBigUint64(0, BigInt(step))
    const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter))
    const offset = digest.getUint8(digest.byteLength - 1) & 15
    return String((digest.getUint32(offset) & 0x7fffffff) % 1000000).padStart(6, '0')
  }

  const write = (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter ? setter.call(input, value) : (input.value = value)
    input.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertReplacementText', data: value}))
    input.dispatchEvent(new Event('change', {bubbles: true}))
  }
  const currentDigits = (slots, field) => {
    if (slots.length >= 6) return slots.slice(0, 6).map(el => el.value).join('')
    return String(field?.value || '').replace(/\D/g, '')
  }
  const continueButton = () => {
    const buttons = shown('button,input[type="submit"]')
    const named = buttons.find(el => /^(?:Continue|Confirm|Verify|Submit|Log in|Sign in|继续|確認|确认|验证|登录)/i.test(caption(el)))
    if (named) return named
    const submits = buttons.filter(el => el.type === 'submit' || el.getAttribute('type') === 'submit')
    return submits.length === 1 ? submits[0] : null
  }
  const submit = async (form, button) => {
    if (button) {
      const until = Date.now() + 2500
      while (Date.now() < until && !enabled(button)) await pause()
      if (enabled(button)) button.click()
      if (!onPage()) return true
    }
    if (form && typeof form.requestSubmit === 'function') {
      try { form.requestSubmit(button || undefined) } catch { /* keep waiting for navigation */ }
    }
    const wait = Date.now() + 4500
    while (onPage() && Date.now() < wait) await pause()
    return !onPage()
  }

  const value = await totp()
  const deadline = Date.now() + 20_000
  let filled = false
  while (Date.now() < deadline) {
    if (!onPage()) return 'submitted'
    const inputs = shown('input').filter(el => ['text', 'tel', 'number', 'password'].includes(el.type) || !el.type)
    const slots = inputs.filter(el => el.maxLength === 1)
    const field = inputs.find(el => el.autocomplete === 'one-time-code' || /^(?:code|otp|totp|verification_code)$/i.test(el.name) || el.inputMode === 'numeric')
      || (slots.length ? null : inputs.find(el => el.maxLength === 6 || el.maxLength === 8 || !el.maxLength))
    const present = currentDigits(slots, field)
    if (/^\d{6}$/.test(value) && present !== value && !filled) {
      if (slots.length >= 6) {
        for (let i = 0; i < 6; i++) write(slots[i], value[i])
      } else if (field && enabled(field) && !field.readOnly) {
        write(field, value)
      } else {
        await pause()
        continue
      }
      filled = true
    } else if (!/^\d{6}$/.test(present)) {
      await pause()
      continue
    }
    const button = continueButton()
    const form = (slots[0] || field)?.form || button?.form
    if (await submit(form, button)) return 'submitted'
    await pause()
  }
  return 'manual'
}
