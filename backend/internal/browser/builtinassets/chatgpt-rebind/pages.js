export function pageCall(action, arg) {
  const visible = e => !!(e && e.getBoundingClientRect().width && e.getBoundingClientRect().height && getComputedStyle(e).visibility !== 'hidden')
  const buttons = () => [...document.querySelectorAll('button,a,[role="button"]')].filter(visible)
  const labelOf = el => ((el.getAttribute('aria-label') || '') + '\n' + (el.innerText || '')).trim()
  const dialogs = () => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible)
  const authDialogCopy = /check your (?:email|inbox)|enter the verification code we just sent|log in or sign up|welcome back|choose an account/i
  const dialog = () => {
    const nodes = dialogs().filter(el => typeof el.querySelector === 'function')
    return nodes.find(el => authDialogCopy.test(el.innerText || ''))
      || nodes.find(el => el.querySelector('input[type="email"], input[type="password"], input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"]'))
      || nodes[0]
      || document.querySelector('[role="dialog"]')
  }
  const clickNamed = (pattern, root = document) => {
    const node = [...root.querySelectorAll('button,a,[role="button"]')].filter(visible).find(el => pattern.test(labelOf(el)))
    if (!node) return false
    node.click()
    return true
  }
  const fillInput = (input, value, password = false) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    const write = next => { setter ? setter.call(input, next) : (input.value = next) }
    input.focus({ preventScroll: true })
    if (input._valueTracker) input._valueTracker.setValue('')
    if (password) {
      write(value)
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: String(value) }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return
    }
    write('')
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
    let written = ''
    for (const char of String(value)) {
      written += char
      write(written)
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: char }))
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
  const namedButton = (pattern, root = document) => [...root.querySelectorAll('button,a,[role="button"]')].filter(visible).find(el => pattern.test(labelOf(el).split('\n')[0]))
  const accountEmailState = expected => {
    const change = buttons().find(el => /change email|更改邮箱|更换邮箱/i.test(labelOf(el)))
    const current = /change email:\s*(\S+@\S+)/i.exec(change ? labelOf(change) : '')?.[1]
      || (document.querySelector('main')?.innerText.match(/Email\nThe email address linked to your account\n(\S+@\S+)/i) || [])[1]
      || ''
    const want = (expected || '').trim().toLowerCase()
    return { current, matches: !!want && current.toLowerCase() === want, canChange: !!change }
  }
  const billingEditButton = () => {
    const heading = [...document.querySelectorAll('div,h2,h3')].find(el => /^(Billing information|账单信息)$/i.test((el.innerText || '').trim()))
    const root = heading?.closest('div.flex')?.parentElement || heading?.parentElement
    return [...(root?.querySelectorAll('button') || [])].find(el => visible(el) && /^(Edit|编辑)$/i.test(el.innerText.trim()))
      || buttons().find(el => el.innerText.trim() === 'Edit' || el.innerText.trim() === '编辑')
  }
  const receiptEditorPattern = /email future receipts|未来收据|工作邮箱|收据邮箱/i
  const receiptToggle = row => row?.querySelector('button[role="switch"], [role="switch"], input[type="checkbox"]')
  const billingPageReady = () => {
    const main = document.querySelector('main')?.innerText || ''
    return /Billing information|账单信息|Billing email|账单邮箱|Payment method|付款方式|Invoice history|发票|Upgrade to Plus|升级到 Plus|Manage plan|管理套餐|Email future receipts|未来收据|收据邮箱/i.test(main)
      || !!billingEditButton()
  }
  const loginRequired = () => location.hostname === 'auth.openai.com'
    || /\/(?:auth|log-in|login)(?:\/|$)/i.test(location.pathname)
    || buttons().some(el => /^(Log in|Sign in|登录|登入)$/i.test(el.innerText.trim()))
  const settingsReady = () => /Account|Billing|Security and login|账号|账单|安全/.test(document.querySelector('main')?.innerText || '')
  const actions = {
    accountEmailState: () => accountEmailState(arg),
    openChangeEmail: () => clickNamed(/change email|更改邮箱|更换邮箱/i),
    submitNewEmail: async () => {
      const box = dialog()
      if (!box) return 'missing-dialog'
      const input = box.querySelector('input[type="email"], input[name="email"]')
      const send = [...box.querySelectorAll('button')].find(el => /send verification email|发送验证邮件|发送验证/i.test(labelOf(el)))
      if (!input || !send || !arg) return 'missing-form'
      fillInput(input, arg)
      await waitEnabled(send)
      send.click()
      return 'submitted'
    },
    verificationState: () => {
      const box = dialog() || document
      const text = box.innerText || ''
      if (/invalid|incorrect|couldn't|could not|错误|无效/i.test(text) && /code|验证码/i.test(text)) return 'rejected'
      const slots = [...box.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
      const code = box.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"], input[inputmode="numeric"]')
      if (slots.length >= 6 || code) return 'code'
      if (/send verification email|Edit email|Enter your new email/i.test(text)) return 'email'
      if (/verified|updated|email address has been|已更新|已验证/i.test(text)) return 'done'
      return 'waiting'
    },
    submitVerificationCode: async () => {
      const digits = String(arg || '').replace(/\D/g, '')
      const box = dialog() || document
      if (digits.length !== 6) return 'invalid-code'
      const slots = [...box.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
      const input = box.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"], input[inputmode="numeric"], input[type="text"], input[type="tel"]')
      if (slots.length >= 6) {
        for (let i = 0; i < 6; i++) fillInput(slots[i], digits[i])
      } else {
        if (!input) return 'missing-form'
        fillInput(input, digits, true)
      }
      const confirm = [...box.querySelectorAll('button')].find(el => {
        const line = labelOf(el).split('\n')[0].trim()
        return /^(Continue|Confirm|Verify|Submit|继续|确认|验证)$/i.test(line)
      })
      if (!confirm) return 'missing-form'
      await waitEnabled(confirm, 2500)
      if (confirm.disabled) return 'disabled'
      const form = (slots[0] || input)?.form || confirm.form
      submitControl(form, confirm)
      confirm.click()
      const filled = (input && String(input.value || '').replace(/\D/g, '') === digits)
        || (slots.length >= 6 && slots.slice(0, 6).every((el, i) => el.value === digits[i]))
      return filled ? 'submitted' : 'not-filled'
    },
    dismissUnrelatedDialogs: () => {
      const box = dialog()
      if (!box) return false
      const text = box.innerText || ''
      if (/Keep Plus/i.test(text) && /Continue to cancel/i.test(text)) {
        return clickNamed(/^Keep Plus$/i, box) || clickNamed(/^Close$/i, box)
      }
      return false
    },
    receiptEmailState: () => {
      const row = document.getElementById('billing-email-future-receipts')
      const toggle = receiptToggle(row)
      const main = document.querySelector('main')?.innerText || ''
      const blob = `${row?.innerText || ''}\n${dialog()?.innerText || ''}\n${main}`
      const current = (main.match(/Work email\n(\S+@\S+)/i) || blob.match(/\b(\S+@\S+\.(?:outlook|hotmail|live)\.[^\s]+)\b/i) || blob.match(/\b(\S+@\S+)\b/) || [])[1] || ''
      const want = (arg || '').trim().toLowerCase()
      const enabled = toggle?.getAttribute('aria-checked') === 'true' || toggle?.getAttribute('data-state') === 'checked' || toggle?.checked === true
      const labeled = buttons().find(el => receiptEditorPattern.test(labelOf(el)))
      return {
        current, enabled, matches: !!want && current.toLowerCase() === want,
        canEdit: !!(toggle || labeled || (row && visible(row))),
        pageReady: billingPageReady() || !!(toggle || labeled || row),
      }
    },
    openReceiptEditor: () => {
      const row = document.getElementById('billing-email-future-receipts')
      const toggle = receiptToggle(row)
      if (toggle && toggle.getAttribute('aria-checked') !== 'true' && toggle.getAttribute('data-state') !== 'checked' && toggle.checked !== true) {
        toggle.click()
        return true
      }
      if (row) { row.click(); return true }
      return clickNamed(receiptEditorPattern)
    },
    receiptDialogReady: () => {
      const box = dialog()
      return !!box && /work email|工作邮箱|email future receipts|未来收据|收据邮箱/i.test(box.innerText || '')
    },
    billingDialogReady: () => {
      const box = [...document.querySelectorAll('[role="dialog"]')].find(el => visible(el) && /billing email|账单邮箱|edit billing information/i.test(el.innerText || ''))
      if (!box) return false
      const input = box.querySelector('input[name="billing-email"], input[type="email"]')
      const save = namedButton(/^(Save|保存)$/i, box) || box.querySelector('button[type="submit"]')
      return !!(input && save && visible(input) && visible(save))
    },
    submitReceiptEmail: async () => {
      const box = [...document.querySelectorAll('[role="dialog"]')].find(el => visible(el) && /work email|工作邮箱|email future receipts|未来收据|收据邮箱/i.test(el.innerText || ''))
      if (!box) return 'missing-dialog'
      const input = box.querySelector('input[type="email"]')
      const save = namedButton(/^(Save|保存)$/i, box) || box.querySelector('button[type="submit"]')
      if (!input || !save || !arg) return 'missing-form'
      fillInput(input, arg)
      await waitEnabled(save)
      save.click()
      return 'submitted'
    },
    billingEmailState: () => {
      const current = (document.querySelector('main')?.innerText.match(/Billing email\n([^\n]+)/i) || [])[1] || ''
      const want = (arg || '').trim().toLowerCase()
      return { current, matches: !!want && current.toLowerCase() === want, canEdit: !!billingEditButton() }
    },
    openBillingEditor: () => {
      const btn = billingEditButton()
      if (!btn) return false
      btn.click()
      return true
    },
    submitBillingEmail: async () => {
      const box = [...document.querySelectorAll('[role="dialog"]')].find(el => visible(el) && /billing email|账单邮箱|edit billing information/i.test(el.innerText || ''))
      if (!box) return 'missing-dialog'
      const input = box.querySelector('input[name="billing-email"], input[type="email"]')
      const save = namedButton(/^(Save|保存)$/i, box) || [...box.querySelectorAll('button')].find(el => visible(el) && /^(Save|保存)$/i.test(labelOf(el).split('\n')[0])) || box.querySelector('button[type="submit"]')
      if (!input || !save || !arg) return 'missing-form'
      fillInput(input, arg)
      await waitEnabled(save)
      save.click()
      return 'submitted'
    },
    openActiveSessions: () => clickNamed(/Active sessions|活动会话|活跃会话/i),
    logoutOtherSessions: () => {
      const main = document.querySelector('main') || document.body
      const rows = [...main.querySelectorAll('button')].filter(el => visible(el) && /^Log out$|^退出$|^登出$/i.test(el.innerText.trim()))
      const others = rows.filter(button => {
        const text = button.closest('li,article,section,div')?.innerText || ''
        return !/Current session|当前会话|本机会话/i.test(text)
      })
      if (others[0]) others[0].click()
      return { remaining: others.length, loggedOut: others[0] ? 1 : 0 }
    },
    confirmSessionLogout: () => {
      const box = dialog()
      if (!box) return false
      const text = box.innerText || ''
      if (!/log out|sign out|session|退出|登出/i.test(text)) return false
      if (/keep plus|edit email|work email|billing email/i.test(text)) return false
      return clickNamed(/^(Log out|Confirm|Continue|退出|确认)$/i, box)
    },
    openSignInApps: () => clickNamed(/Sign in with ChatGPT|使用 ChatGPT 登录/i),
    signInAppCount: () => {
      const btn = buttons().find(el => /Sign in with ChatGPT|使用 ChatGPT 登录/i.test(labelOf(el)))
      const labeled = labelOf(btn || '')
      if (btn) {
        const count = Number((labeled.match(/Sign in with ChatGPT[\s\S]*?\n(\d+)\s*$/i) || labeled.match(/\n(\d+)\s*$/) || [])[1])
        return Number.isFinite(count) ? count : -1
      }
      const main = document.querySelector('main')?.innerText || ''
      const matched = main.match(/Sign in with ChatGPT\n[^\n]*\n(\d+)/i) || main.match(/使用 ChatGPT 登录\n[^\n]*\n(\d+)/)
      const count = Number(matched?.[1])
      return Number.isFinite(count) ? count : -1
    },
    revokeSignInApps: () => {
      const names = /revoke|remove access|disconnect|撤销|移除访问|断开/i
      const targets = buttons().filter(el => names.test(labelOf(el)))
      targets.forEach(el => el.click())
      return targets.length
    },
    settingsReady: () => settingsReady(),
    locationStartsWith: () => typeof arg === 'string' && location.href.startsWith(arg),
    accountPageReady: () => accountEmailState('').canChange
      || /The email address linked to your account|关联的电子邮件|关联的邮箱/i.test(document.querySelector('main')?.innerText || ''),
    loginRequired: () => loginRequired(),
    authSignupState: () => {
      const text = document.body?.innerText || document.documentElement?.innerText || ''
      if (/^\/create-account(?:\/|$)/.test(location.pathname)) return 'signup'
      if (/create your account|创建你的账户|创建您的账号|创建你的账号/i.test(text)) return 'signup'
      return ''
    },
    pageMentionsEmail: () => {
      const want = String(arg || '').trim().toLowerCase()
      if (!want) return false
      return (document.body?.innerText || '').toLowerCase().includes(want)
    },
    authPageKind: () => {
      const text = document.body?.innerText || ''
      if (/oops|unknown error/i.test(text) && /try again/i.test(text)) return 'error'
      if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return 'password'
      const box = dialog()
      const surface = [
        box && visible(box) ? box.innerText : '',
        ...dialogs().map(el => el.innerText || ''),
        text,
      ].filter(Boolean).join('\n')
      const inbox = /^\/email-verification(?:\/|$)/.test(location.pathname)
        || /check your (?:email|inbox)|enter the verification code we just sent/i.test(surface)
      if (inbox && !/authenticator (?:app|code)|authentication app|身份验证器|身份驗證器/i.test(surface)) return 'email-code'
      if (document.querySelector('input[name="code"], input[name="verification_code"], input[autocomplete="one-time-code"]')) return 'totp'
      if (/mfa-challenge|authenticator app/i.test(location.href + '\n' + surface)) return 'totp-wait'
      return 'other'
    },
    clickTryAgain: () => clickNamed(/^Try again$/i),
    authPasswordField: () => [...document.querySelectorAll('input[type="password"]')].some(visible),
    continueAuthPassword: () => {
      if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return 'password'
      const resetPassword = /reset password|forgot(?: your)? password|忘记密码|忘記密碼|重设密码|重設密碼/i
      const passwordChoice = /^(?:OR\s+)?(?:Use (?:a |your )?password(?: instead)?|(?:Continue|Log in|Sign in) with (?:a |your )?password(?: instead)?|Password|使用密码(?:登录)?|改用密码|使用密碼(?:登入)?|密码登录)$/i
      const captionsOf = el => [
        el.getAttribute?.('aria-label'),
        el.matches?.('input[type="submit"]') ? el.value : el.innerText,
        el.value,
        labelOf(el),
      ].map(value => String(value || '').trim().replace(/\s+/g, ' ')).filter(Boolean)
      const choice = buttons().find(el => {
        const captions = captionsOf(el)
        if (captions.some(caption => resetPassword.test(caption))) return false
        if ((el.name === 'intent' || el.name === '__intent__') && String(el.value || '').toLowerCase() === 'password') return true
        return captions.some(caption => passwordChoice.test(caption))
      })
      if (choice) {
        choice.formNoValidate = true
        choice.click()
        return 'continued'
      }
      return 'missing'
    },
    openPasswordLogin: () => {
      if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return 'password'
      const switched = actions.continueAuthPassword()
      if (switched !== 'missing') return switched
      if (location.origin !== 'https://auth.openai.com' && location.origin !== 'https://chatgpt.com') return 'missing'
      const next = new URL('/log-in/password', 'https://auth.openai.com')
      try {
        const authPage = new URL(location.href).searchParams.get('auth_page')
        if (authPage && /^[\w.-]{1,200}$/.test(authPage)) next.searchParams.set('auth_page', authPage)
      } catch { /* keep the password page without auth_page */ }
      location.assign(next.href)
      return 'navigated'
    },
    submitAuthPassword: async () => {
      const input = [...document.querySelectorAll('input[type="password"]')].find(visible)
      const submit = [...document.querySelectorAll('button[type="submit"]')].filter(visible).find(el =>
        /^(Continue|Log in|Sign in|继续|登录)$/i.test(labelOf(el).split('\n')[0]) && el.name !== 'socialOrAuth0Connection')
      if (!input || !submit || !arg) return 'missing-form'
      fillInput(input, arg, true)
      await waitEnabled(submit)
      submitControl(input.form || submit.form, submit)
      return 'submitted'
    },
    inboxPrepare: () => {
      const items = [...document.querySelectorAll('.mail-item, [class*="mail-item"]')]
      items[0]?.click()
      return items.length
    },
    loggedInChatGPT: () => {
      if (loginRequired()) return false
      return settingsReady()
        || !!document.querySelector('button[aria-label="Open profile menu"]')
        || buttons().some(el => /Open profile menu|打开个人资料菜单/i.test(labelOf(el)))
    },
    pageText: () => document.querySelector('main')?.innerText || '',
    inboxCode: () => {
      const openaiHint = /openai|chatgpt|verification code|verify your email|确认你的邮箱|验证码/i
      const source = document.body?.innerText || document.documentElement?.innerText || ''
      if (!source.trim()) return ''
      const blocks = source.split(/\n{2,}/)
      const preferred = blocks.filter(block => openaiHint.test(block))
      const search = preferred.length ? preferred : [source]
      for (const block of search) {
        const labeled = block.match(/(?:verification )?code is\s+(\d{6})|验证码[是为：:\s]+(\d{6})/i)
        if (labeled) return labeled[1] || labeled[2]
        const codes = [...block.matchAll(/\b(\d{6})\b/g)].map(match => match[1])
        if (codes.length) return codes[0]
      }
      return ''
    },
  }
  if (!Object.hasOwn(actions, action)) throw new Error('unknown page action')
  return actions[action]()
}

export function logoutOtherSessions() {
  return pageCall('logoutOtherSessions')
}

export function signInAppCount() {
  return pageCall('signInAppCount')
}
