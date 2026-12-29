export function pageCall(action, arg, readerURL) {
  // A reused tab can navigate between opening the reader and filling it.
  if (action.startsWith('hotmail') && location.origin + '/' !== readerURL) return null
  if (['securityState', 'passwordChangeConfirmed', 'submitNewPassword', 'read2FASecret', 'submitTOTP'].includes(action) &&
      !['https://chatgpt.com', 'https://auth.openai.com'].includes(location.origin)) return null
  const visible = e => {
    if (!e) return false
    const style = getComputedStyle(e)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
    if (typeof e.checkVisibility === 'function') {
      try {
        if (e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true
      } catch { /* fall through */ }
    }
    const rect = e.getBoundingClientRect()
    if (rect.width && rect.height) return true
    return document.visibilityState !== 'visible' && e.isConnected
  }
  const visiblePassword = input => visible(input) &&
    !input.closest('dialog:not([open]),[hidden],[inert],[aria-hidden="true"]')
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
    try { input.focus({ preventScroll: true }) } catch { /* background tab */ }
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
  const hasSize = node => {
    const { width, height } = node.getBoundingClientRect()
    return width > 0 && height > 0
  }
  const settingControl = node => visible(node) && hasSize(node) && !node.disabled
    && node.getAttribute('aria-disabled') !== 'true'
    && !node.closest('[hidden],[inert],[aria-hidden="true"],[data-message-author-role],[contenteditable="true"]')
  const onExistingPasswordLogin = () => {
    const here = new URL(location.href)
    return window === window.top && here.origin === 'https://auth.openai.com' && !here.username && !here.password
      && /^\/log-in\/password\/?$/.test(here.pathname)
  }
  const pendingLoginForm = email => {
    if (!onExistingPasswordLogin() || !email || actions.loginState() !== 'password') return null
    const passwordInputs = [...document.querySelectorAll('input[type="password"]')]
      .filter(input => hasSize(input) && visiblePassword(input))
    if (passwordInputs.length !== 1) return null
    const [input] = passwordInputs
    const form = input.form
    if (!form?.contains(input) || !settingControl(input) || input.readOnly || input.matches(':disabled')
        || input.name !== 'password' || input.autocomplete.toLowerCase().split(/\s+/).includes('new-password')) return null

    const controls = [...form.querySelectorAll('button[type="submit"],button:not([type]),input[type="submit"]')]
      .filter(button => button.form === form && button.type === 'submit' && settingControl(button) && !button.matches(':disabled')
        && (!button.name || button.name === 'intent' && button.value === 'validate')
        && /^(?:Continue|Next|Log in|Login|Sign in|继续|繼續|下一步|登录|登入|登錄)$/i.test(
          (button.getAttribute('aria-label') || button.innerText || button.value || '').trim()))
    if (controls.length !== 1) return null
    const [button] = controls
    const target = button.getAttribute('formtarget') || form.target || document.querySelector('base[target]')?.target
    const method = button.hasAttribute('formmethod') ? button.formMethod : form.method
    let destination
    try {
      destination = new URL(button.hasAttribute('formaction') ? button.formAction : form.action, location.href)
    } catch {
      return null
    }
    if (method !== 'post' || (target && target !== '_self') || destination.origin !== location.origin
        || destination.username || destination.password || !/^\/log-in\/password\/?$/.test(destination.pathname)) return null

    const area = form.closest('main,[role="dialog"]') || form
    const text = area.innerText || ''
    const sameEmail = value => value.trim().toLowerCase() === email
    if (text.split(/[\s<>]+/u).some(word => word.includes('@') && !sameEmail(word))) return null
    let identified = text.split('\n').some(line => sameEmail(line))
    for (const field of form.elements) {
      if (field === input || !field.matches('input')) continue
      const labels = [...(field.labels || []), ...(field.getAttribute('aria-labelledby') || '').trim().split(/\s+/)
        .map(id => document.getElementById(id)).filter(Boolean)]
      const labelledEmail = field.type === 'text' && field.readOnly &&
        [field.getAttribute('aria-label') || '', ...labels.map(label => label.innerText || '')].some(label =>
          /^(?:e-?mail(?: address)?|(?:电子邮件|電子郵件|邮箱|郵箱)(?:地址)?)[:：]?$/i.test(label.trim()))
      const accountField = labelledEmail || field.matches('input[type="email"],input[name="email"],input[name="username"],input[autocomplete="username"],input[autocomplete="email"]')
      if (!accountField || !field.value?.trim()) continue
      if (!sameEmail(field.value)) return null
      if (field.type !== 'hidden' && settingControl(field)) identified = true
    }
    return identified ? { input, button } : null
  }
  const securitySettingsScope = () => {
    if (location.origin !== 'https://chatgpt.com') return null
    const security = /^\/settings\/security\/?$/i.test(location.pathname) && !location.hash
    const legacy = location.pathname === '/' && /^#settings\/security\/?(?:\?.*)?$/i.test(location.hash)
    if (security) return document.querySelector('main')
    return legacy ? dialogs().at(-1) : null
  }
  const standalonePasswordControl = () => {
    const scope = securitySettingsScope()
    if (!scope) return null
    const matches = []
    for (const control of scope.querySelectorAll('button,a,[role="button"]')) {
      if (!settingControl(control)) continue
      const labels = [control.innerText, control.getAttribute('aria-label')].map(label => label?.trim())
      const add = labels.some(label => /^(?:Add\s+password|添加密码|新增密碼)$/i.test(label))
      const change = labels.some(label => /^(?:Change\s+password|修改密码|更改密码|變更密碼)$/i.test(label))
      if (add && change) return null
      if (add || change) matches.push({ control, action: add ? 'add' : 'change' })
    }
    return matches.length === 1 ? matches[0] : null
  }
  const passwordMenuTrigger = () => {
    const scope = securitySettingsScope()
    const controls = [...(scope?.querySelectorAll('button[aria-label="Password actions"][aria-haspopup="menu"]') || [])]
      .filter(button => {
        if (!button.id || button.disabled || button.getAttribute('aria-disabled') === 'true'
            || button.closest('[hidden],[inert],[data-message-author-role],[contenteditable="true"]')) return false
        // Radix can hide the page from accessibility while its own menu is open.
        if (button.getAttribute('aria-expanded') !== 'true' && !settingControl(button)) return false
        const caption = button.parentElement?.previousElementSibling
        return /^Password\s*\n\s*Manage the password you use to log in$/i.test(caption?.innerText.trim() || '')
      })
    return controls.length === 1 ? controls[0] : null
  }
  const passwordMenuChoice = trigger => {
    if (trigger?.getAttribute('aria-expanded') !== 'true') return null
    const id = trigger.getAttribute('aria-controls')
    const menu = id && document.getElementById(id)
    if (!menu || menu.getAttribute('role') !== 'menu' || menu.getAttribute('aria-labelledby') !== trigger.id || !settingControl(menu)) return null
    const choices = []
    for (const control of menu.querySelectorAll('[role="menuitem"]')) {
      if (!settingControl(control) || control.closest('[role="menu"]') !== menu || control.hasAttribute('data-disabled')) continue
      const text = (control.getAttribute('aria-label') || control.innerText || '').trim()
      if (/^Add(?: password)?$/i.test(text)) choices.push({ action: 'add', control })
      if (/^Change(?: password)?$/i.test(text)) choices.push({ action: 'change', control })
    }
    return choices.length === 1 ? choices[0] : null
  }
  const authenticatorControl = () => {
    const scope = securitySettingsScope()
    const setupLabel = 'Use an authenticator code'
    const setupDescription = 'Use one-time codes from an authenticator app'
    const groups = [...(scope?.querySelectorAll(`[role="group"][aria-label="${setupLabel}"]`) || [])]
    const rows = [...(scope?.querySelectorAll('[id="security-authenticator"]') || [])]
    if (rows.length) {
      if (rows.length !== 1 || /Loading security settings/i.test(scope.innerText || '')) return null
      const row = rows[0]
      const section = row.closest('section')
      if (!section || !scope.contains(section) || !settingControl(row) ||
          !section.innerText.split('\n').some(line => line.trim() === 'Multi-factor authentication (MFA)') ||
          groups.some(group => !group.contains(row) && !row.contains(group))) return null
      const switches = [...row.querySelectorAll('button[role="switch"]')].filter(settingControl)
      const linkedCopy = (control, attribute) => {
        const id = control.getAttribute(attribute)?.trim()
        if (!id || /\s/.test(id)) return null
        const node = document.getElementById(id)
        return node && settingControl(node) ? node : null
      }
      if (!switches.length && groups.length === 1 && groups[0] === row) {
        const choices = [...row.querySelectorAll('button')].filter(settingControl)
        if (choices.length !== 1) return null
        const control = choices[0]
        const description = linkedCopy(control, 'aria-describedby')
        if (control.getAttribute('role') || control.getAttribute('aria-checked') !== null ||
            control.innerText.trim() !== setupLabel || !description ||
            !(row.contains(description) || description.parentElement === row.parentElement) ||
            description.innerText.trim() !== setupDescription) return null
        return { control, enabled: false }
      }
      if (!switches.length && !groups.length) {
        const controls = row.querySelectorAll('button,a,[role="button"]')
        const control = controls[0]
        const lines = row.innerText.split('\n').map(line => line.trim()).filter(Boolean)
        if (controls.length !== 1 || control.tagName !== 'BUTTON' || !settingControl(control) ||
            control.getAttribute('aria-label') !== 'Authenticator app actions' ||
            control.getAttribute('aria-haspopup') !== 'menu' || control.getAttribute('aria-expanded') !== 'false' ||
            lines.length !== 3 || lines[0] !== 'Authenticator app' || lines[1] !== setupDescription || lines[2] !== 'On') return null
        return { enabled: true }
      }
      if (switches.length !== 1) return null
      const control = switches[0]
      const checked = control.getAttribute('aria-checked')
      if (checked !== 'false' && checked !== 'true') return null
      const hasLinkedCopy = (attribute, expected) => {
        const node = linkedCopy(control, attribute)
        return !!node && row.contains(node) && node.innerText.trim() === expected
      }
      if (!hasLinkedCopy('aria-labelledby', 'Authenticator app') ||
          !hasLinkedCopy('aria-describedby', setupDescription)) return null
      return { control, enabled: checked === 'true' }
    }
    if (groups.length) {
      if (groups.length !== 1) return null
      const group = groups[0]
      const section = group.closest('section')
      const lines = (section?.innerText || '').split('\n').map(line => line.trim())
      if (!lines.includes('Multi-factor authentication (MFA)') || !lines.includes(setupDescription)
          || /Loading security settings/i.test(scope.innerText || '')) return null
      const choices = []
      for (const control of group.querySelectorAll('button')) {
        if (!settingControl(control)) continue
        const checked = control.getAttribute('aria-checked')
        if (control.getAttribute('role') === 'switch' && (checked === 'true' || checked === 'false')) {
          choices.push({ control, enabled: checked === 'true' })
        } else if (control.innerText.trim() === setupLabel) {
          choices.push({ control, enabled: false })
        }
      }
      return choices.length === 1 ? choices[0] : null
    }
    const section = [...document.querySelectorAll('section')].find(node =>
      /Authenticator app/i.test(node.innerText || '') && !/Use one-time codes from an authenticator app/i.test(node.innerText || ''),
    )
    const control = section?.querySelector('button[role="switch"]')
    return control ? { control, enabled: control.getAttribute('aria-checked') === 'true' } : null
  }
  const settingsReady = () => /Account|Billing|Security and login|账号|账单|安全|Active sessions|活动会话|活跃会话/.test(document.querySelector('main')?.innerText || '')
  const signInAppsTitle = /^(?:Sign in with ChatGPT|使用 ChatGPT 登录|使用 ChatGPT 登入|使用 ChatGPT 登錄)$/i
  const revokeAppControl = /^(?:Revoke(?: access)?|Remove access|Disconnect(?: app)?|Disconnect|撤销(?:访问|授权)?|移除访问|断开(?:连接)?|解除连接|撤銷(?:存取|授權)?|中斷連線)$/i
  const appRowHint = /an agent you connected|connected to ChatGPT|已连接|已授權|已授权/i
  const emptySignInApps = /^(?:No (?:connected |authorized )?apps(?: or (?:sites|websites))?(?: are connected| found| to display| yet)?[.!]?|You (?:haven['’]t signed in to|have not signed in to|don['’]t have|do not have) any (?:connected |authorized )?apps\b.*|(?:没有|目前没有|暂无)(?:任何)?(?:已连接|关联|已授权)?(?:的)?应用.*|(?:未连接|未授权|尚未授权)(?:任何)?应用.*)$/i
  const appTextLines = text => String(text || '').split('\n').map(line => line.trim()).filter(Boolean)
  const appCountFromLine = line => {
    const count = Number(/^\(?(\d+)\)?(?:\s+(?:(?:connected|authorized)\s+)?apps?)?$/i.exec(line || '')?.[1])
    return Number.isSafeInteger(count) ? count : -1
  }
  const signInAppsCountFromMain = main => {
    const lines = appTextLines(main?.innerText)
    const title = lines.findIndex(line => signInAppsTitle.test(line))
    if (title < 0) return -1
    const next = lines[title + 1]
    if (/review .*apps|manage .*access|已登录|已登入|已授[权權]|管理.*(?:访问|存取)/i.test(next || '')) return appCountFromLine(lines[title + 2])
    return appCountFromLine(next)
  }
  const revocationControl = (root, pattern) => [...root.querySelectorAll('button,a,[role="button"]')].find(el =>
    visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
    (pattern.test((el.getAttribute('aria-label') || '').trim()) || pattern.test((el.innerText || '').trim())),
  )
  const signInAppsState = () => {
    const main = document.querySelector('main')
    const openDialogs = dialogs()
    const topDialog = openDialogs.at(-1)
    const entry = buttons().find(el => appTextLines(labelOf(el)).some(line => signInAppsTitle.test(line)))
    const appGroup = [...document.querySelectorAll('[role="group"][aria-label]')]
      .find(el => visible(el) && signInAppsTitle.test(el.getAttribute('aria-label') || ''))
    const dialogView = openDialogs.find(box => signInAppsTitle.test(appTextLines(box.innerText)[0] || ''))
    const mainHeading = main?.querySelector('h1')
    const mainView = !entry && mainHeading && visible(mainHeading) && signInAppsTitle.test(mainHeading.innerText?.trim() || '')
    const view = dialogView || appGroup || (mainView ? main : null)
    let count = -1
    if (view) {
      const tabs = [...view.querySelectorAll('[role="tab"]')].filter(visible)
      const allTab = tabs.find(el => /^(?:All|全部|所有)$/i.test(appTextLines(el.innerText)[0] || ''))
      if (allTab) count = appCountFromLine(appTextLines(labelOf(allTab)).at(-1))
      const showsAll = !tabs.length || allTab?.getAttribute('aria-selected') === 'true'
      if (count < 0 && showsAll && appTextLines(view.innerText).some(line => emptySignInApps.test(line))) count = 0
    }
    if (count < 0 && entry) count = appCountFromLine(appTextLines(labelOf(entry)).at(-1))
    if (count < 0 && !view) count = signInAppsCountFromMain(main)
    return { count, entry, view, topDialog }
  }
  const updateSignInApps = previousAction => {
    const { count, entry, view, topDialog } = signInAppsState()
    const waiting = { action: 'wait', count }
    const click = (control, next) => {
      if (!control || control.disabled || control.getAttribute('aria-disabled') === 'true') return waiting
      control.click()
      return { action: next, count }
    }
    if (previousAction === 'confirm') return waiting
    if (topDialog && topDialog !== view) {
      const copy = topDialog.innerText || ''
      const title = appTextLines(copy)[0] || ''
      const appPrompt = /^(?:Revoke access|Remove access|Disconnect (?:this )?app|撤销(?:访问|授权)|移除访问|撤銷(?:存取|授權))(?:[?？]|\s|$)/i.test(title)
      const inProgress = previousAction === 'revoke' && /revok|remove access|disconnect|撤[销銷]|移除访问|断开|中斷/i.test(copy)
      if (!(appPrompt && view) && !inProgress) return waiting
      if (/log\s*out|sign\s*out|退出|登出/i.test(title)) return waiting
      const confirm = revocationControl(topDialog, revokeAppControl) || revocationControl(topDialog, /^(?:Confirm|确认|確認)$/i)
      return click(confirm, 'confirm')
    }
    if (count === 0 || previousAction === 'revoke') return waiting
    const root = view || document.querySelector('main') || document
    const revoke = revocationControl(root, revokeAppControl)
    if (revoke) return click(revoke, 'revoke')
    if (previousAction === 'open-app') return waiting
    const appRow = [...root.querySelectorAll('button,a,[role="button"]')].find(el => {
      if (!visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false
      const lines = appTextLines(labelOf(el))
      const first = lines[0] || ''
      if (signInAppsTitle.test(first) || /^(?:Back|返回|All|全部|所有|Apps|应用|Sites|网站)$/i.test(first)) return false
      return appRowHint.test(lines.join('\n')) || (view && view.contains(el) && lines.length > 1 && !/review .*apps|manage .*access/i.test(lines.join('\n')))
    })
    if (appRow) return click(appRow, 'open-app')
    if (previousAction === 'open') return waiting
    return click(entry, 'open')
  }
  const actions = {
    loggedInChatGPT: () => {
      if (loginRequired()) return false
      const profile = !!document.querySelector('button[aria-label="Open profile menu"]')
        || buttons().some(el => /Open profile menu|打开个人资料菜单/i.test(labelOf(el))
          || /^(?:Account menu|Open (?:the )?profile menu|账户菜单|帳戶選單)$/i.test((el.getAttribute('aria-label') || el.innerText || '').trim())
          || ['profile-button', 'accounts-profile-button'].includes(el.getAttribute('data-testid')))
      if (profile) return true
      if (location.hostname === 'chatgpt.com' && /\/settings\//i.test(location.pathname)) return true
      return /Account|Billing|Security|账号|账单|安全/.test(document.querySelector('main')?.innerText || '')
    },
    openLoginSidebar: () => {
      if (location.origin !== 'https://chatgpt.com' || location.pathname !== '/' || location.hash || loginRequired()
          || dialogs().some(settingControl) || /just a moment|verify (?:that )?you are human|security verification|人机验证/i.test(document.title)
          || document.querySelector('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]')
          || [...document.querySelectorAll('input[type="email"],input[type="password"]')].some(settingControl)) return false
      const candidates = [...document.querySelectorAll('button')].filter(button => !button.form && settingControl(button)
        && /^(?:Show sidebar|打开侧边栏|開啟側邊欄)$/i.test(button.getAttribute('aria-label') || button.innerText.trim()))
      if (candidates.length !== 1) return false
      candidates[0].click()
      return true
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
      const input = [...document.querySelectorAll('input[type="email"], input[name="email"], input[name="login_hint"], input[autocomplete="username"], input[autocomplete="email"]')].find(visible)
      const continueBtn = buttons().find(el => /^(Continue|继续|繼續)$/i.test(labelOf(el).split('\n')[0]))
      if (!input || !arg) return 'missing'
      fillInput(input, arg)
      return input.value === arg ? 'filled' : 'not-filled'
    },
    clickContinue: async () => {
      const emailInput = [...document.querySelectorAll('input[type="email"], input[name="email"], input[name="login_hint"], input[autocomplete="username"], input[autocomplete="email"]')].find(visible)
      const roots = [emailInput?.form, dialogs().at(-1), emailInput?.closest('[role="dialog"],[role="alertdialog"],form,section,div'), document].filter(Boolean)
      let button
      for (const root of roots) {
        button = [...root.querySelectorAll('button,a,[role="button"]')].filter(visible).find(el => /^(Continue|继续|繼續)$/i.test(labelOf(el).split('\n')[0].trim()))
        if (button) break
      }
      if (!button) {
        button = buttons().find(el => /^(Continue|继续|繼續)$/i.test(labelOf(el).split('\n')[0].trim()))
      }
      if (!button) return 'missing'
      await waitEnabled(button)
      submitControl(emailInput?.form || button.form, button)
      button.click()
      return 'clicked'
    },
    loginState: () => {
      const text = document.body?.innerText || ''
      if (/just a moment|verify you are human|确认您是真人/i.test(document.title + '\n' + text)
          || document.querySelector?.('iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]')) return 'manual'
      if (/check your (?:email|inbox)|enter the verification code we just sent|验证码[已就]?发送|请查收(?:邮件|邮箱)/i.test(text)
        || /\/email-verification\/?$/i.test(location.pathname)) return 'email-code'
      if (/\/mfa-challenge\//i.test(location.pathname) || /authenticator (?:app|code)|身份验证器/i.test(text)) return 'totp'
      if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return 'password'
      if ([...document.querySelectorAll('input[type="email"], input[name="email"], input[name="login_hint"], input[autocomplete="username"], input[autocomplete="email"]')].some(visible)) return 'email'
      if (/how do you want to log in/i.test(text) && /continue with email/i.test(text)) return 'chooser'
      if (loginRequired()) return 'login'
      return 'unknown'
    },
    submitPendingLoginPassword: () => {
      const email = typeof arg?.email === 'string' ? arg.email.trim().toLowerCase() : ''
      const password = typeof arg?.password === 'string' ? arg.password : ''
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password) return 'missing'
      const login = pendingLoginForm(email)
      if (!login || login.input.value) return 'missing'
      const { input, button } = login
      const href = location.href
      fillInput(input, password, true)
      const current = pendingLoginForm(email)
      if (location.href !== href || current?.input !== input || current?.button !== button || input.value !== password) {
        if (input.value === password) input.value = ''
        return 'missing'
      }
      button.click()
      return 'submitted'
    },
    pendingLoginOutcome: () => {
      if (!onExistingPasswordLogin()) return 'unknown'
      const errorText = /^(?:(?:wrong|incorrect|invalid) (?:email(?: address)? or )?password|(?:the )?password (?:you entered )?is (?:wrong|incorrect|invalid)|密码(?:不正确|错误)|密碼(?:不正確|錯誤))(?:[.!。]|$)/i
      const errorField = document.querySelector('input[type="password"][aria-invalid="true"]')
      const ids = [errorField?.getAttribute('aria-errormessage'), errorField?.getAttribute('aria-describedby')]
        .filter(Boolean).join(' ').trim().split(/\s+/)
      const error = [...document.querySelectorAll('[role="alert"],[aria-live]'), ...ids.map(id => document.getElementById(id)).filter(Boolean)]
        .some(node => settingControl(node) && errorText.test(node.innerText.trim()))
      return error ? 'rejected' : 'waiting'
    },
    clickContinueWithEmail: () => clickNamed(/^(?:Continue with email|Use email|使用电子邮件继续|用邮箱(?:继续|登录)|邮箱登录)$/i),
    verificationState: () => {
      const box = dialogs().at(-1) || document
      const text = box.innerText || ''
      if (/oops|an error occurred/i.test(document.title || '') || /oops, an error occurred/i.test(text)) return 'oops'
      if (/couldn't send|could not send|未能发送|无法发送/i.test(text) && /resend|重新发送|重发/i.test(text)) return 'need-resend'
      if (/invalid|incorrect|couldn't|could not|错误|无效/i.test(text) && /code|验证码/i.test(text) && !/couldn't send|could not send|oops/i.test(text)) return 'rejected'
      const slots = [...box.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
      const code = box.querySelector('input[autocomplete="one-time-code"], input[name="code"], input[name="verification_code"], input[inputmode="numeric"]')
      if (slots.length >= 6 || code) return 'code'
      return 'waiting'
    },
    clickForgotPassword: () => clickNamed(/forgot password|忘记密码|忘记口令/i),
    clickOneTimeCode: () => clickNamed(/one-time code|一次性验证码|一次性代码/i),
    clickResendEmail: () => clickNamed(/^(Resend email|Resend|重新发送|重发邮件)$/i),
    wakePage: () => {
      try {
        Object.defineProperty(document, 'hidden', { configurable: true, get() { return false } })
        Object.defineProperty(document, 'visibilityState', { configurable: true, get() { return 'visible' } })
        document.dispatchEvent(new Event('visibilitychange'))
      } catch { /* page may lock these */ }
      return { hidden: document.hidden, vis: document.visibilityState, hasFocus: document.hasFocus() }
    },
    submitVerificationCode: async () => {
      const digits = String(arg || '').replace(/\D/g, '')
      if (digits.length !== 6) return 'invalid-code'
      const roots = [...dialogs(), document]
      let slots = []
      let input
      for (const root of roots) {
        slots = [...root.querySelectorAll('input')].filter(el => visible(el) && el.maxLength === 1)
        input = [...root.querySelectorAll('input[name="code"], input[autocomplete="one-time-code"], input[inputmode="numeric"]')].find(el => visible(el) && el.placeholder !== 'Email address' && el.name !== 'email')
        if (slots.length >= 6 || input) break
      }
      if (!slots.length && !input) {
        input = [...document.querySelectorAll('input[name="code"], input[autocomplete="one-time-code"], input[inputmode="numeric"]')].find(el => el.placeholder !== 'Email address' && el.name !== 'email')
      }
      if (slots.length >= 6) {
        for (let i = 0; i < 6; i++) fillInput(slots[i], digits[i])
      } else {
        if (!input) return 'missing-form'
        fillInput(input, digits, true)
        if (String(input.value || '').replace(/\D/g, '') !== digits) fillInput(input, digits, true)
      }
      const confirm = [...document.querySelectorAll('button')].filter(el => visible(el) || el.isConnected).find(el => /^(Continue|Confirm|Verify|Submit(?:\s+code)?|继续|确认|验证|提交(?:验证码)?)$/i.test(labelOf(el).split('\n')[0].trim()))
      const filled = (input && String(input.value || '').replace(/\D/g, '') === digits)
        || (slots.length >= 6 && slots.slice(0, 6).every((el, i) => el.value === digits[i]))
      if (!filled) return 'not-filled'
      await new Promise(resolve => setTimeout(resolve, 250))
      if (!confirm) {
        const form = (slots[0] || input)?.form
        if (form && typeof form.requestSubmit === 'function') {
          form.requestSubmit()
          return 'submitted'
        }
        return 'missing-submit'
      }
      await waitEnabled(confirm, 2500)
      submitControl((slots[0] || input)?.form || confirm.form, confirm)
      confirm.click()
      return 'submitted'
    },
    hotmailReady: () => !!document.getElementById('singleLineInput') && !!document.getElementById('heroReadSingleBtn'),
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
      const source = document.body?.innerText || ''
      const labeled = source.match(/(?:LATEST (?:OTP|VERIFICATION) CODE|MÃ OTP MỚI NHẤT|MÃ XÁC MINH MỚI NHẤT|最新(?:OTP\s*)?(?:验证码|驗證碼))[\s\S]{0,200}?(\d{6})/i)
      if (labeled) return labeled[1]
      const el = document.getElementById('singleOtpCode')
      const digits = String(el?.textContent || el?.innerText || '').replace(/\D/g, '')
      if (digits.length === 6) return digits
      const login = source.match(/(?:temporary ChatGPT (?:login |verification )?code|临时 ChatGPT 登录代码|登录代码)[\s\S]{0,80}?(\d{6})/i)
      return login ? login[1] : ''
    },
    openSecurity: () => {
      if (/\/settings\/security\/?$/i.test(location.pathname) || /#settings\/Security/i.test(location.hash) || /[?&]action=enable/.test(location.search)) return 'ready'
      location.assign('https://chatgpt.com/settings/security')
      return 'navigated'
    },
    securityState: () => {
      const passwordRow = buttons().find(el => /^Password\b/m.test(labelOf(el)) && /Manage the password|Add|Change/i.test(labelOf(el)))
      const passwordLabel = passwordRow ? labelOf(passwordRow) : ''
      const authenticator = authenticatorControl()
      const canAddPassword = /Add/i.test(passwordLabel) && !/Change/i.test(passwordLabel)
      const canChangePassword = /Change/i.test(passwordLabel)
      const newPasswordForm = [...document.querySelectorAll('input[type="password"]')].filter(visiblePassword).length >= 2
      const standalone = !passwordRow && !newPasswordForm && standalonePasswordControl()
      const trigger = !passwordRow && !standalone && !newPasswordForm ? passwordMenuTrigger() : null
      const passwordAction = standalone?.action || passwordMenuChoice(trigger)?.action
      return {
        ready: !!(passwordRow || authenticator || passwordAction),
        ...(trigger && { passwordMenu: true }),
        hasPassword: canChangePassword || passwordAction === 'change',
        canAddPassword: canAddPassword || passwordAction === 'add',
        canChangePassword: canChangePassword || passwordAction === 'change',
        has2FA: authenticator?.enabled === true,
        canEnable2FA: !!authenticator && !authenticator.enabled,
        newPasswordForm,
      }
    },
    openPasswordMenu: () => {
      const trigger = passwordMenuTrigger()
      if (!trigger) return false
      if (trigger.getAttribute('aria-expanded') === 'true') return true
      trigger.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, pointerType: 'mouse',
      }))
      return true
    },
    clickAddPassword: () => {
      const row = buttons().find(el => /^Password\b/m.test(labelOf(el)) && /Manage the password you use to log in/i.test(labelOf(el)))
      if (location.origin !== 'https://chatgpt.com') return false
      if (!row) {
        const entry = standalonePasswordControl() || passwordMenuChoice(passwordMenuTrigger())
        if (!entry || entry.action !== arg) return false
        entry.control.click()
        return true
      }
      const add = [...row.querySelectorAll('button,a,[role="button"]')].find(el => /^(Add|Change)$/i.test((el.innerText || '').trim()))
      ;(add || row).click()
      return true
    },
    clickDialogContinue: () => {
      const box = dialogs().at(-1) || document
      const node = [...box.querySelectorAll('button')].filter(visible).find(el => /^(Continue|Next|Done)$/i.test(labelOf(el).split('\n')[0]))
      if (!node || node.disabled) return false
      node.click()
      return true
    },
    clickNotNow: () => clickNamed(/^(Not now|Skip|以后再说)$/i),
    sessionExpired: () => /session has expired|please log in again|会话已过期|请重新登录/i.test(document.body?.innerText || ''),
    sessionEnded: () => /session ended/i.test(document.title || '') || /this session has ended|session ended/i.test(document.body?.innerText || ''),
    authError: () => /oops|an error occurred/i.test(document.title || '') || /oops, an error occurred|your password reset code has expired/i.test(document.body?.innerText || ''),
    clickTryAgain: () => clickNamed(/^(Try again|Retry|重试|再试一次)$/i),
    clickSetupKey: () => {
      const box = dialogs().at(-1) || document
      if (clickNamed(/^(Key)$/i, box)) return true
      return clickNamed(/Can'?t scan|Enter the code manually|Enter (?:a |the )?key|手动输入/i, box)
    },
    clickMFASwitch: () => {
      const entry = authenticatorControl()
      if (!entry || entry.enabled) return false
      entry.control.click()
      return true
    },
    passwordChangeConfirmed: () => /^(?:password (?:has been )?(?:changed|reset|updated)(?: successfully)?|your password has been (?:changed|reset|updated)(?: successfully)?|密码(?:已|修改)成功|密码已(?:更改|重置|更新))[.!。]?$/im.test(
      document.querySelector('main')?.innerText || document.body?.innerText || ''
    ),
    submitNewPassword: async () => {
      const box = dialogs().at(-1) || document
      const passwords = [...box.querySelectorAll('input[type="password"]')].filter(visiblePassword)
      if (passwords.length < 1 || !arg) return 'missing-form'
      const targets = passwords.length >= 3 ? passwords.slice(-2) : passwords.slice(0, 2)
      for (const input of targets) fillInput(input, arg, true)
      const confirm = [...box.querySelectorAll('button')].find(el => /^(Continue|Save|Confirm|Update|Submit|继续|保存|确认)$/i.test(labelOf(el).split('\n')[0].trim()))
      if (!confirm) return 'missing-form'
      if (!await waitEnabled(confirm)) return 'disabled'
      confirm.click()
      return 'submitted'
    },
    clickEnable2FA: () => clickNamed(/Enable|Turn on|Add authenticator|启用|开启|開啟/) && true
      || clickNamed(/authenticator app|验证器应用|雙重驗證/i),
    reveal2FASecret: () => clickNamed(/can'?t scan|can't scan|enter (?:a |the )?key|无法扫描|不能扫描|手动输入|用密钥/i),
    read2FASecret: () => {
      const dialog = dialogs().at(-1)
      const main = !dialog && document.querySelector('main')
      const userContent = 'article,[data-message-author-role],[contenteditable="true"]'
      const setupTitle = /^(?:Set up an authenticator app|设置验证器应用|設定驗證器應用程式)$/i
      const setup = main && !main.querySelector(userContent) &&
        [...main.querySelectorAll('h1,h2,h3,[role="heading"]')].some(heading =>
          visible(heading) && hasSize(heading) && !heading.closest('[hidden],[inert],[aria-hidden="true"]')
          && setupTitle.test(heading.innerText.trim()),
        )
      const source = (dialog || (setup && main))?.innerText || ''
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
      const input = [...box.querySelectorAll('input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"], input[type="text"], input[type="tel"]')].find(el => visible(el) || el.isConnected)
      if (slots.length >= 6) {
        for (let i = 0; i < 6; i++) fillInput(slots[i], digits[i])
      } else if (input) {
        fillInput(input, digits, true)
      } else {
        return 'missing-form'
      }
      await new Promise(resolve => setTimeout(resolve, 250))
      const confirm = [...box.querySelectorAll('button')].find(el => /^(Continue|Confirm|Verify|Enable|Submit(?:\s+code)?|继续|确认|验证|启用|提交(?:验证码)?)$/i.test(labelOf(el).split('\n')[0].trim()))
      if (confirm) {
        await waitEnabled(confirm, 4000)
        submitControl((slots[0] || input)?.form || confirm.form, confirm)
        confirm.click()
      }
      return 'submitted'
    },
    accountEmail: () => {
      if (location.origin !== 'https://chatgpt.com') return ''
      const change = buttons().find(el => /change email|更改邮箱|更换邮箱/i.test(labelOf(el)))
      return /(?:change email|更改邮箱|更换邮箱)[:：]\s*(\S+@\S+)/i.exec(change ? labelOf(change) : '')?.[1]
        || (document.querySelector('main')?.innerText.match(/(?:Email|邮箱)\s*\n(?:The email address linked to your account|与你的账号关联的电子邮件地址)\s*\n(\S+@\S+)/i) || [])[1]
        || ''
    },
    pageText: () => document.body?.innerText || '',
    settingsReady: () => settingsReady(),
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
      const box = dialogs().at(-1)
      if (!box) return false
      const text = box.innerText || ''
      if (!/log out|sign out|session|退出|登出/i.test(text)) return false
      if (/keep plus|edit email|work email|billing email/i.test(text)) return false
      return clickNamed(/^(Log out|Confirm|Continue|退出|确认)$/i, box)
    },
    signInAppCount: () => signInAppsState().count,
    updateSignInApps: () => updateSignInApps(arg),
    refreshSignInApps: () => {
      const appsTab = buttons().find(el => /^(?:Apps|应用)\n/i.test(labelOf(el)))
      const allTab = buttons().find(el => /^(?:All|全部|所有)\n/i.test(labelOf(el)))
      if (appsTab && allTab) {
        if (arg === 'apps') {
          allTab.click()
          return 'all'
        }
        appsTab.click()
        return 'apps'
      }
      const entry = buttons().find(el => appTextLines(labelOf(el)).some(line => signInAppsTitle.test(line)))
      if (entry) {
        entry.click()
        return 'open'
      }
      return ''
    },
  }
  if (!Object.hasOwn(actions, action)) throw new Error('unknown page action')
  return actions[action]()
}
