export function pageCall(action, arg) {
  const visible = e => !!(e && e.getBoundingClientRect().width && e.getBoundingClientRect().height && getComputedStyle(e).visibility !== 'hidden')
  const buttons = () => [...document.querySelectorAll('button,a,[role="button"]')].filter(visible)
  const labelOf = el => ((el.getAttribute('aria-label') || '') + '\n' + (el.innerText || '')).trim()
  const clickNamed = (pattern, root = document) => {
    const node = [...root.querySelectorAll('button,a,[role="button"]')].filter(visible).find(el => pattern.test(labelOf(el)))
    if (!node) return false
    node.click()
    return true
  }
  const fillInput = (input, value, password = false) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    const write = next => { setter ? setter.call(input, next) : (input.value = next) }
    input.focus({ preventScroll: true })
    if (input._valueTracker) input._valueTracker.setValue('')
    write('')
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
    if (password) {
      write(value)
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: String(value) }))
    } else {
      let written = ''
      for (const char of String(value)) {
        written += char
        write(written)
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: char }))
      }
    }
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const waitEnabled = async (el, ms = 2500) => {
    const start = Date.now()
    while (el && el.disabled && Date.now() - start < ms) await new Promise(resolve => setTimeout(resolve, 100))
    return !!(el && !el.disabled)
  }
  const submitControl = (form, button) => {
    if (form && typeof form.requestSubmit === 'function') form.requestSubmit(button || undefined)
    else button?.click()
  }
  const loginRequired = () => location.hostname === 'auth.openai.com'
    || /\/(?:auth|log-in|login)(?:\/|$)/i.test(location.pathname)
    || buttons().some(el => /^(Log in|Sign in|登录|登入)$/i.test(el.innerText.trim()))
  const dialogs = () => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible)
  const actions = {
    loggedInChatGPT: () => {
      if (loginRequired()) return false
      return !!document.querySelector('button[aria-label="Open profile menu"]')
        || buttons().some(el => /Open profile menu|打开个人资料菜单/i.test(labelOf(el)))
        || /Account|Billing|Security|账号|账单|安全/.test(document.querySelector('main')?.innerText || '')
    },
    clickLogin: () => {
      const button = document.querySelector('[data-testid="login-button"]')
      if (button && visible(button)) {
        button.click()
        return true
      }
      return clickNamed(/^(?:Log in|Login|Sign in|登录|登入|登錄)$/i)
    },
    fillEmail: () => {
      const input = [...document.querySelectorAll('input[type="email"], input[name="email"], input[autocomplete="username"], input[autocomplete="email"]')].find(visible)
      const continueBtn = buttons().find(el => /^(Continue|继续|繼續)$/i.test(labelOf(el).split('\n')[0]))
      if (!input || !arg) return 'missing'
      fillInput(input, arg)
      return input.value === arg ? 'filled' : 'not-filled'
    },
    clickContinue: async () => {
      const button = buttons().find(el => /^(Continue|Log in|Sign in|继续|繼續|登录|登入)$/i.test(labelOf(el).split('\n')[0]))
      if (!button) return 'missing'
      await waitEnabled(button)
      submitControl(button.form, button)
      button.click()
      return 'clicked'
    },
    loginState: () => {
      const text = document.body?.innerText || ''
      if (/check your (?:email|inbox)|enter the verification code we just sent|验证码[已就]?发送|请查收(?:邮件|邮箱)/i.test(text)
        || /\/email-verification\/?$/i.test(location.pathname)) return 'email-code'
      if (/authenticator (?:app|code)|身份验证器/i.test(text)) return 'totp'
      if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return 'password'
      if ([...document.querySelectorAll('input[type="email"], input[name="email"], input[autocomplete="username"]')].some(visible)) return 'email'
      if (loginRequired()) return 'login'
      return 'unknown'
    },
    verificationState: () => {
      const box = dialogs().at(-1) || document
      const text = box.innerText || ''
      if (/invalid|incorrect|couldn't|could not|错误|无效/i.test(text) && /code|验证码/i.test(text)) return 'rejected'
      const slots = [...box.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
      const code = box.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"], input[inputmode="numeric"]')
      if (slots.length >= 6 || code) return 'code'
      return 'waiting'
    },
    submitVerificationCode: async () => {
      const digits = String(arg || '').replace(/\D/g, '')
      const box = dialogs().at(-1) || document
      if (digits.length !== 6) return 'invalid-code'
      const slots = [...box.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
      const input = box.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"], input[inputmode="numeric"], input[type="text"], input[type="tel"]')
      if (slots.length >= 6) {
        for (let i = 0; i < 6; i++) fillInput(slots[i], digits[i])
      } else {
        if (!input) return 'missing-form'
        fillInput(input, digits, true)
      }
      const confirm = [...box.querySelectorAll('button')].find(el => /^(Continue|Confirm|Verify|Submit|继续|确认|验证)$/i.test(labelOf(el).split('\n')[0].trim()))
      if (confirm) {
        await waitEnabled(confirm, 2500)
        submitControl((slots[0] || input)?.form || confirm.form, confirm)
        confirm.click()
      }
      const filled = (input && String(input.value || '').replace(/\D/g, '') === digits)
        || (slots.length >= 6 && slots.slice(0, 6).every((el, i) => el.value === digits[i]))
      return filled ? 'submitted' : 'not-filled'
    },
    hotmailFill: () => {
      const input = document.getElementById('singleLineInput')
      if (!input || !arg) return 'missing'
      fillInput(input, arg, true)
      return String(input.value || '').trim() === String(arg).trim() ? 'filled' : 'not-filled'
    },
    hotmailRead: () => {
      const button = document.getElementById('heroReadSingleBtn')
      if (!button) return 'missing'
      button.click()
      return 'clicked'
    },
    hotmailCode: () => {
      const el = document.getElementById('singleOtpCode')
      const digits = String(el?.textContent || el?.innerText || '').replace(/\D/g, '')
      if (digits.length === 6) return digits
      const source = document.body?.innerText || ''
      const labeled = source.match(/LATEST OTP CODE[\s\S]{0,80}?(\d{6})|MÃ OTP MỚI NHẤT[\s\S]{0,80}?(\d{6})/i)
      return labeled ? (labeled[1] || labeled[2]) : ''
    },
    openSecurity: () => {
      if (/\/settings\/security\/?$/i.test(location.pathname) || /#settings\/Security/i.test(location.hash)) return 'ready'
      location.assign('https://chatgpt.com/settings/security')
      return 'navigated'
    },
    securityState: () => {
      const main = document.querySelector('main')?.innerText || document.body?.innerText || ''
      const addPassword = buttons().find(el => /^(Add password|Create password|Set password|添加密码|设置密码|建立密碼)$/i.test(labelOf(el).split('\n')[0]))
      const changePassword = buttons().find(el => /^(Change password|Update password|修改密码|更改密码|變更密碼)$/i.test(labelOf(el).split('\n')[0]))
      const enable2FA = buttons().find(el => /^(Enable|Turn on|Add authenticator|启用|开启|開啟).{0,24}(2FA|two-factor|authenticator|验证器)|^(Enable two-factor authentication|Enable authenticator app)$/i.test(labelOf(el)))
      const disable2FA = buttons().find(el => /^(Disable|Turn off|Remove).{0,24}(2FA|two-factor|authenticator)|停用.{0,12}验证器/i.test(labelOf(el)))
      return {
        ready: /Password|Two-factor|Multi-factor|密码|双重|验证器|Security/i.test(main),
        hasPassword: !addPassword && !!changePassword,
        canAddPassword: !!addPassword,
        canChangePassword: !!changePassword,
        has2FA: !!disable2FA && !enable2FA,
        canEnable2FA: !!enable2FA,
      }
    },
    clickAddPassword: () => clickNamed(/^(Add password|Create password|Set password|Change password|Update password|添加密码|设置密码|修改密码|更改密码)$/i),
    submitNewPassword: async () => {
      const box = dialogs().at(-1) || document
      const passwords = [...box.querySelectorAll('input[type="password"]')].filter(visible)
      if (passwords.length < 1 || !arg) return 'missing-form'
      for (const input of passwords.slice(0, 2)) fillInput(input, arg, true)
      const confirm = [...box.querySelectorAll('button')].find(el => /^(Continue|Save|Confirm|Update|Submit|继续|保存|确认)$/i.test(labelOf(el).split('\n')[0].trim()))
      if (!confirm) return 'missing-form'
      await waitEnabled(confirm)
      submitControl(passwords[0].form || confirm.form, confirm)
      confirm.click()
      return 'submitted'
    },
    clickEnable2FA: () => clickNamed(/Enable|Turn on|Add authenticator|启用|开启|開啟/) && true
      || clickNamed(/authenticator app|验证器应用|雙重驗證/i),
    reveal2FASecret: () => clickNamed(/can'?t scan|can't scan|enter (?:a |the )?key|无法扫描|不能扫描|手动输入|用密钥/i),
    read2FASecret: () => {
      const source = (dialogs().at(-1) || document).innerText || ''
      const otpauth = /otpauth:\/\/totp\/[^\s]+[?&]secret=([A-Z2-7=]+)/i.exec(source)
      if (otpauth) return otpauth[1].replace(/=+$/, '')
      const grouped = source.match(/\b([A-Z2-7]{4}(?:[\s-]+[A-Z2-7]{4}){3,7})\b/)
      if (grouped) return grouped[1].replace(/[\s-]+/g, '')
      const compact = source.match(/\b([A-Z2-7]{16,64})\b/)
      return compact ? compact[1] : ''
    },
    submitTOTP: async () => {
      const digits = String(arg || '').replace(/\D/g, '')
      const box = dialogs().at(-1) || document
      if (digits.length !== 6) return 'invalid-code'
      const slots = [...box.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
      const input = box.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"], input[type="text"], input[type="tel"]')
      if (slots.length >= 6) {
        for (let i = 0; i < 6; i++) fillInput(slots[i], digits[i])
      } else if (input) {
        fillInput(input, digits, true)
      } else {
        return 'missing-form'
      }
      const confirm = [...box.querySelectorAll('button')].find(el => /^(Continue|Confirm|Verify|Enable|Submit|继续|确认|验证|启用)$/i.test(labelOf(el).split('\n')[0].trim()))
      if (confirm) {
        await waitEnabled(confirm)
        submitControl((slots[0] || input)?.form || confirm.form, confirm)
        confirm.click()
      }
      return 'submitted'
    },
    accountEmail: () => {
      const change = buttons().find(el => /change email|更改邮箱|更换邮箱/i.test(labelOf(el)))
      return /change email:\s*(\S+@\S+)/i.exec(change ? labelOf(change) : '')?.[1]
        || (document.querySelector('main')?.innerText.match(/Email\nThe email address linked to your account\n(\S+@\S+)/i) || [])[1]
        || ''
    },
  }
  if (!Object.hasOwn(actions, action)) throw new Error('unknown page action')
  return actions[action]()
}
