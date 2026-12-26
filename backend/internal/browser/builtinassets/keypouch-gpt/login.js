import { checkHelpTab } from './help.js'

export const deviceLimitMessage = 'OpenAI 已接受登录，当前设备数已达上限。'

const messages = {
  success: ['success', '已确认此实例登录的是所选 ChatGPT 账号。'],
  helpSignedIn: ['success', '已确认 ChatGPT 帮助中心处于登录状态。'],
  helpLoginRequired: ['loginRequired', '请选用已授权的账号登录 ChatGPT 帮助中心。'],
  helpUnconfirmed: ['manual', '未能确认帮助中心的登录状态，请在帮助中心标签页中继续。'],
  deviceLimit: ['success', deviceLimitMessage],
  deviceLimitUnverified: ['manual', 'OpenAI 显示设备数已达上限，请在登录标签页核对账号。'],
  mismatch: ['mismatch', '页面上的邮箱与所选账号不同，已保留当前登录状态。'],
  accountLimit: ['manual', '此实例已登录两个 ChatGPT 账号。请在登录标签页选择一个账号退出，再重试登录。'],
  reauthAccountSelection: ['manual', '请在 ChatGPT 官网核对当前账号后继续登录。'],
  accountSwitchPending: ['manual', 'ChatGPT 尚未确认切换到所选账号，请在登录标签页查看进度。'],
  signOutFailed: ['manual', 'ChatGPT 未能完成退出，请在登录标签页核对账号后继续。'],
  accountNotFound: ['failed', 'OpenAI 要求为此邮箱创建账号，本次按未找到 ChatGPT 账号处理，已停止自动登录。'],
  signup: ['manual', 'OpenAI 打开了注册页面，请核对所选记录的邮箱和登录方式。'],
  signupPassword: ['manual', 'OpenAI 仍只提供注册密码入口，请在登录标签页核对邮箱和账号原有的登录方式。'],
  sessionEnded: ['manual', 'OpenAI 登录会话已结束，请在 ChatGPT 账号菜单中重新添加账号。'],
  challenge: ['manual', '请在登录标签页中完成人机验证。'],
  emailCode: ['manual', '请在登录标签页中完成邮箱或短信验证。'],
  authenticator: ['manual', '请在登录标签页中填写身份验证器验证码，或在 Ant 本机账号记录中检查 2FA 密钥。'],
  codeRejected: ['failed', '验证码不正确，已停止自动登录。'],
  totpRejected: ['failed', 'OpenAI 未接受身份验证器动态码，已停止自动登录。'],
  passwordRequired: ['manual', '这条记录没有登录密码，请在登录标签页中继续。'],
  passwordIdentity: ['manual', '未能确认密码页的邮箱，请在登录标签页核对账号后继续。'],
  passwordSubmitted: ['submitted', '已在 OpenAI 授权页提交密码，请在该页继续。'],
  passwordPageChanged: ['manual', '密码页已切换，请在原授权页继续。'],
  external: ['manual', '请在登录标签页中完成当前身份验证。'],
  unknown: ['manual', '未能确认登录表单或当前账号，请在登录标签页中继续。'],
  redirectStalled: ['manual', '登录跳转未完成，请在登录标签页查看当前页面后继续。'],
  passwordTimeout: ['manual', 'OpenAI 的密码登录页请求超时，请在登录标签页中继续。'],
  stalled: ['manual', '登录页面未继续，请在实例中查看网页提示。'],
  interrupted: ['manual', '已停止自动填写，可在登录标签页中继续。'],
  interaction: ['manual', '登录页面收到了输入或点击，已停止自动填写。请在该标签页继续。'],
  rejected: ['failed', '网站未接受登录信息，请检查所选账号及网页提示。'],
  unavailable: ['failed', '无法访问此次登录的标签页，请重新打开登录。'],
}

const loginEntry = 'https://chatgpt.com/auth/login'
const signInRedirectPages = ['https://chatgpt.com/auth/login_with', 'https://auth.openai.com/oauth/authorize']
const loginTimeout = 90_000
const redirectTimeout = 15_000
const redirectRetryWindow = 120_000
const passwordRetryLimit = 2
const passwordRetryDelay = 2000
const passwordRetryStages = ['email', 'usePassword', 'openPasswordLogin', 'password']
const loginRestartStages = ['login', 'addAccount', 'selectAccount', 'anotherAccount', ...passwordRetryStages]

function result(reason) {
  const [status, message] = messages[reason]
  return { status, message }
}

// Local authenticator seeds use Base32, HMAC-SHA1, six digits and a 30-second time step.
// Derive each code in the extension page. Only that code goes to the form.
async function authenticatorCode(secret, now) {
  const data = []
  let buffer = 0, bits = 0
  for (const c of secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase()) {
    const digit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c)
    if (digit < 0) return null
    buffer = (buffer << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      data.push((buffer >>> bits) & 255)
    }
  }
  if (!data.length) return null
  const key = await crypto.subtle.importKey('raw', new Uint8Array(data), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const counter = new DataView(new ArrayBuffer(8))
  const step = Math.floor(now / 30000)
  counter.setBigUint64(0, BigInt(step))
  const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter))
  const offset = digest.getUint8(digest.byteLength - 1) & 15
  const code = (digest.getUint32(offset) & 0x7fffffff) % 1000000
  return { value: String(code).padStart(6, '0'), expires: (step + 1) * 30000 }
}

// Chrome serializes this function into the extension's isolated world. All DOM
// decisions (including the final form/account check) run in that document.
function loginPage(request) {
  const here = new URL(location.href)
  const official = u => u.protocol === 'https:' && !u.username && !u.password && (u.origin === 'https://chatgpt.com' || u.origin === 'https://auth.openai.com')
  if (window !== window.top || !official(here)) return 'external'
  const chat = here.origin === 'https://chatgpt.com'
  if (request.help && chat) return 'external'
  const settings = chat && (/^\/settings\/account\/?$/i.test(here.pathname) || (here.pathname === '/' && /^#settings\/account$/i.test(here.hash)))
  const firstPartyLogin = url => {
    if (!request.reauthenticateSameAccount && !request.help) return true
    if (request.help && url.origin !== 'https://auth.openai.com') return false
    if (/\/(?:consent|sign-in-with-chatgpt|logout)(?:\/|$)/i.test(url.pathname)) return false
    const redirects = url.searchParams.getAll('redirect_uri')
    if (!redirects.length) return true
    if (redirects.length !== 1) return false
    try {
      const destination = new URL(redirects[0])
      if (request.help) return !destination.username && !destination.password && destination.origin === 'https://help.openai.com'
      return official(destination) && destination.origin === 'https://chatgpt.com'
    } catch { return false }
  }
  if (!firstPartyLogin(here) || request.reauthenticateSameAccount && !request.openedLogin
    && (!chat || here.pathname !== '/' || here.hash) && !(settings && request.checkingReauthCurrent)) return 'external'
  const boundPassword = !!request.passwordPageURL
  if (boundPassword && (here.origin !== 'https://auth.openai.com' || here.pathname !== '/log-in/password' || here.href !== request.passwordPageURL)) return 'passwordPageChanged'

  const key = '__antKeyPouchLogin'
  let guard = request.receiptOnly ? { id: request.id } : globalThis[key]
  if (request.end) {
    if (guard?.id === request.id) { guard.events.abort(); delete globalThis[key] }
    return 'ended'
  }
  if (request.stage && guard?.id !== request.id) return 'interrupted'
  if (guard?.id !== request.id) {
    guard?.events.abort()
    guard = { id: request.id, events: new AbortController(), interrupted: false, submitted: new Set() }
    globalThis[key] = guard
    const stop = () => {
      if (guard.interrupted) return
      guard.interrupted = 'interaction'
      guard.events.abort()
      // The user may navigate before the next poll can see this document.
      chrome.runtime.sendMessage({ type: 'keypouch-login-interaction', id: guard.id }).catch(() => {})
    }
    for (const event of boundPassword ? ['pointerdown', 'keydown', 'input', 'paste'] : ['pointerdown', 'keydown', 'input']) {
      window.addEventListener(event, e => { if (e.isTrusted) stop() }, { capture: true, signal: guard.events.signal })
    }
    window.addEventListener('pagehide', () => {
      const fill = guard.fill
      if (fill?.edited && !guard.submitted.has(fill.stage) && (fill.stage !== 'totp' || !fill.complete)) guard.interrupted ||= 'interrupted'
    }, { signal: guard.events.signal })
    window.addEventListener('submit', event => {
      const fill = guard.fill
      if (fill?.complete && fill.form === event.target) {
        const submitted = () => {
          guard.submitted.add(fill.stage)
          chrome.runtime.sendMessage({ type: 'keypouch-login-submitted', id: guard.id, stage: fill.stage, retry: fill.retry }).catch(() => {})
        }
        // The authenticator form dispatches a separate field-validation
        // submit during input. Its normal Continue button submits the code.
        const submitter = event.submitter, primary = guard.plan?.button
        if (fill.stage === 'totp' && !fill.slots && event.cancelable && primary?.form === fill.form
          && submitter?.form === fill.form && submitter !== primary && submitter.type === 'submit'
          && ['__intent__', 'intent'].includes(submitter.name)
          && /^https:\/\/auth\.openai\.com\/mfa-challenge\/[^/?#]+$/.test(location.href.split(/[?#]/, 1)[0])) {
          let validation = submitter.value === 'validate'
          if (!validation) {
            try {
              const intent = JSON.parse(submitter.value)
              validation = intent?.type === 'validate' && (intent.payload?.name === undefined || intent.payload.name === fill.field.name)
            } catch { /* Unknown intents count as submissions. */ }
          }
          if (validation) {
            // Capture runs before the application's submit handler. Give it
            // the entire dispatch to cancel validation's native form action.
            Promise.resolve().then(() => { if (!event.defaultPrevented) submitted() })
            return
          }
        }
        submitted()
      }
    }, { capture: true, signal: guard.events.signal })
  }
  if (guard.interrupted) return guard.interrupted
  if (!request.stage && request.retry > (guard.retry ?? 0)) {
    // The browser can restore an earlier form with its isolated world intact.
    for (const step of request.retryStages) guard.submitted.delete(step)
    if (request.retryStages.includes(guard.fill?.stage)) guard.fill = undefined
    if (request.retryStages.includes('addAccount')) delete guard.menuClicks
    delete guard.passwordOptionDeadline
    delete guard.passwordIdentityDeadline
    guard.retry = request.retry
  }
  const redirect = request.redirectPages.includes(here.origin + here.pathname)
  if (!redirect && (!document.body || document.readyState === 'loading')) return 'waiting'

  const visible = el => {
    if (boundPassword && (el.closest('[hidden]') || el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false)) return false
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el)
    return el.isConnected && rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.opacity !== '0' && !el.closest('[inert],[aria-hidden="true"]')
  }
  const shown = (scope, selector) => [...scope.querySelectorAll(selector)].filter(visible)
  const label = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim()
  const enabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true'
  const ownPartial = node => guard.fill?.node === node && guard.fill.written === node.value
  const userContent = 'article,[data-message-author-role],[data-testid^="conversation-turn"],[contenteditable],textarea,[role="textbox"]'
  const exactEmail = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
  const loginAccountEmail = el => {
    const emails = new Set()
    const add = value => {
      for (const line of String(value || '').split(/[\n\r]+/).map(line => line.trim().toLowerCase())) {
        if (exactEmail.test(line)) emails.add(line)
      }
    }
    add(el.innerText)
    add(el.getAttribute('aria-label'))
    if (!emails.size) {
      for (const value of [el.innerText, el.getAttribute('aria-label')]) {
        for (const match of String(value || '').toLowerCase().match(/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/g) || []) {
          if (exactEmail.test(match)) emails.add(match)
        }
      }
      for (const node of el.querySelectorAll?.('span') || []) {
        add(node.innerText || node.textContent)
      }
    }
    return emails.size === 1 ? emails.values().next().value : undefined
  }
  const unsafePath = path => !/^\/log-in-or-create-account\/?$/.test(path)
    && /sign[-_]?up|regist(?:er|ration)|create[-_]?account|reset|forgot|recovery|enroll|setup|(?:change|new|update)[-_]?password/i.test(path)
  const logoutPage = chat && /^\/auth\/logout\/?$/.test(here.pathname)
  const dialogs = chat ? shown(document, '[role="dialog"],[role="alertdialog"]') : []
  const expiredPrompt = /your session has expired|please log in again to continue|会话已过期|请重新登录/i
  const expiredDialog = dialogs.find(dialog => !dialog.closest(userContent) && expiredPrompt.test(dialog.innerText))
  const pageCopy = (document.querySelector('main') || document.body)?.innerText || ''
  const sessionExpired = !!expiredDialog || expiredPrompt.test(pageCopy)
  const humanPrompt = /verify (?:that )?you are human|请完成人机验证|請完成人機驗證/i

  if (/just a moment|security verification|verify (?:that )?you are human|人机验证|人機驗證/i.test(document.title)
    || shown(document, 'iframe[src*="challenges.cloudflare.com"],iframe[src*="recaptcha"],iframe[src*="hcaptcha.com"]').length) return 'challenge'
  if (redirect) return humanPrompt.test((document.querySelector('main') || document.body)?.innerText || '') ? 'challenge' : 'signInRedirect'
  if (!request.receiptOnly && !chat && /^\/create-account(?:\/|$)/.test(here.pathname)) return 'signup'
  if (!chat && here.pathname === '/device-limit') {
    if (/^Session ended\b/i.test(document.title)) return 'sessionEnded'
    return shown(document, 'h1').some(el => /^Device limit reached$/i.test(label(el))) ? 'deviceLimit' : 'waiting'
  }
  if (unsafePath(here.pathname)) return 'unknown'
  if (logoutPage) return 'returnFromSignOut'
  if (chat && !settings && !request.receiptOnly && !sessionExpired && !/^\/(?:auth\/login\/?|auth\/login-or-create-account\/?)?$/.test(here.pathname)) return 'unknown'
  // A redirect observed by tabs.get may have just committed a different
  // document. Wait for its next inspection with the usual account checks.
  if (!request.email) return 'waiting'
  const email = request.email.toLowerCase()

  if (settings) {
    // A conversation underneath a dialog can contain arbitrary email/label text.
    const addresses = new Set()
    const accountEmailLabel = /^(?:Email(?: address)?|电子邮件|電子郵件|邮箱|電郵)$/i
    const region = '[role="dialog"],[role="tabpanel"],main'
    const interactive = userContent + ',form,input,select,button,a,[role="button"]'
    const visibleBranch = (node, stop) => {
      for (; node && node !== stop; node = node.parentElement) {
        const style = getComputedStyle(node)
        if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
      }
      return true
    }
    const captionText = node => {
      const [span] = node.children
      const text = node.innerText.trim()
      if (!span) return text
      if (node.children.length === 1 && span.matches('span') && !span.children.length && visible(span) && span.innerText.trim() === text) return text
      return ''
    }
    for (const area of shown(document, region)) {
      if (area.closest(userContent) || !visibleBranch(area)) continue
      if (area.matches('main') && here.pathname === '/') continue
      // The detailed account row has a label and description on one side,
      // with a single static address on the other side of that same row.
      const readDescribedRow = row => {
        if (!row.matches('div') || row.children.length !== 2) return
        const [caption, value] = row.children
        if (caption.children.length !== 1 || value.children.length !== 1) return
        const group = caption.children[0], address = value.children[0]
        if (group.children.length !== 2 || !address.matches('span') || address.children.length) return
        const [heading, description] = group.children
        if (![caption, value, group, heading, description].every(el => el.matches('div'))) return
        if (row.closest(region) !== area || row.closest(interactive) || row.querySelector(interactive) || !visibleBranch(row, area)) return
        if (![row, caption, group, heading, description, value, address].every(visible)) return
        if (!accountEmailLabel.test(captionText(heading)) || captionText(description) !== 'The email address linked to your account') return
        const raw = address.innerText.trim()
        if (exactEmail.test(raw) && value.innerText.trim() === raw) addresses.add(raw.toLowerCase())
      }
      let emailLabel = false
      const readText = text => {
        if (typeof text !== 'string') return
        for (const line of text.split('\n').map(value => value.trim()).filter(Boolean)) {
          if (emailLabel && exactEmail.test(line)) addresses.add(line.toLowerCase())
          emailLabel = accountEmailLabel.test(line)
        }
      }
      const visit = node => {
        if (node.nodeType === Node.TEXT_NODE) return readText(node.textContent)
        if (node.nodeType !== Node.ELEMENT_NODE) return
        if (node.matches(userContent)) { emailLabel = false; return }
        const transparent = getComputedStyle(node).display === 'contents'
        if (!transparent && !visible(node)) return
        if (!transparent && !node.querySelector(userContent)) {
          readText(node.innerText)
          readDescribedRow(node)
          for (const row of node.querySelectorAll('div')) readDescribedRow(row)
          return
        }
        for (const child of node.childNodes) visit(child)
      }
      visit(area)
    }
    if (addresses.size) {
      if (addresses.size !== 1 || !addresses.has(email)) return request.verifyingSwitch && !request.reauthenticateSameAccount ? 'switchUnconfirmed' : 'mismatch'
      if (request.stage === 'openChat') location.assign('https://chatgpt.com/')
      return 'success'
    }
  }

  if (!chat && /passkey|webauthn|\/sso(?:\/|$)/i.test(here.pathname)) return 'external'
  const inboxDialog = dialogs.find(dialog => !dialog.closest(userContent) && /check your (?:email|inbox)|enter the verification code we just sent/i.test(dialog.innerText || ''))
  const emailDialog = dialogs.find(dialog => shown(dialog, 'input[type="email"]').length)
  const authScope = expiredDialog
    || (request.useAccountSwitcher && emailDialog)
    || inboxDialog
    || emailDialog
    || dialogs.find(dialog => shown(dialog, 'input[type="password"]').length)
    || dialogs.find(dialog => shown(dialog, 'input[autocomplete="one-time-code"],input[name="code"]').length)
    || dialogs[0] || document
  const controls = shown(authScope, 'button,a,input[type="submit"],[role="button"]').filter(el => !el.closest(userContent))
  const fields = shown(authScope, 'input').filter(el => !el.closest(userContent))
  const emailInput = el => el.type === 'email' || /^(?:email|username)$/i.test(el.name) || /(?:^|\s)(?:username|email)$/.test(el.autocomplete)
  const emailField = fields.find(emailInput)
  const password = fields.find(el => el.type === 'password')
  const findControl = pattern => controls.find(el => enabled(el) && pattern.test(label(el)))
  const findLogin = () => controls.find(el => enabled(el) && el.getAttribute('data-testid') === 'login-button')
    || findControl(/^(?:Log in(?: again)?|Login|Sign in(?: again)?|登录|重新登录|登入|登錄)$/i)
  const profileTrigger = el => /^(?:Account menu|Open (?:the )?profile menu|个人资料菜单|账户菜单|帳戶選單)$/i.test(el.getAttribute('aria-label') || label(el))
    || ['profile-button', 'accounts-profile-button'].includes(el.getAttribute('data-testid'))
  const sidebarTrigger = el => el.matches('button') && enabled(el) && !el.form
    && /^(?:Show sidebar|打开侧边栏|開啟側邊欄)$/i.test(el.getAttribute('aria-label') || label(el))
  const profileMenu = chat && controls.find(el => enabled(el) && profileTrigger(el))
  if (request.receiptOnly) return profileMenu && authScope === document ? 'signedIn' : 'waiting'
  const chooserHeading = /^(?:Welcome back|Choose an account to continue\.?|Log in(?: or sign up)?|Sign in|欢迎回来|歡迎回來|选择(?:一个)?账户继续\.?|選擇(?:一個)?帳戶繼續\.?|登录(?:或注册)?|登入(?:或註冊)?|登錄(?:或註冊)?)$/i
  const chooserCopy = /welcome back|choose an account to continue|选择(?:一个)?账户继续|選擇(?:一個)?帳戶繼續|欢迎回来|歡迎回來/i
  const scopeCopy = (authScope === document ? document.querySelector('main') : authScope)?.innerText || ''
  const hasChooserCopy = shown(authScope, 'h1,h2,h3,[role="heading"]').some(el => chooserHeading.test(label(el).replace(/\s+/g, ' ')))
    || chooserCopy.test(scopeCopy.split('\n').slice(0, 8).join('\n'))
  const guestChooser = chat && !settings && !profileMenu && (here.pathname.startsWith('/auth/login')
    || (authScope !== document && (request.openedLogin || hasChooserCopy))
    || (here.pathname === '/' && hasChooserCopy))
  const chatLoginSurface = chat && (
    authScope !== document
    || /^\/auth\/(?:login|login-or-create-account)\/?$/i.test(here.pathname)
    || (request.openedLogin && !profileMenu)
  )
  const loginSurfaceText = !chat
    ? (document.querySelector('main') || document.body).innerText
    : (chatLoginSurface ? ((authScope !== document ? authScope : document.querySelector('main') || document.body)?.innerText || '') : '')
  const text = chat ? '' : loginSurfaceText
  if (!chat && humanPrompt.test(text)) return 'challenge'
  const signupCodeEmail = /\benter\s+the\s+verification\s+code\s+we\s+just\s+sent\s+to\s+(\S+)\s+to\s+create\s+your\s+account\b/i.exec(loginSurfaceText)?.[1]
  if (signupCodeEmail && exactEmail.test(signupCodeEmail) && (!chat || authScope === document || !authScope.closest(userContent))) {
    return signupCodeEmail.toLowerCase() === email ? 'accountNotFound' : 'mismatch'
  }
  const alerts = shown(authScope, '[role="alert"],[aria-live="assertive"],[data-error],.error-message')
  const authenticator = /authenticator (?:app|code)|authentication app|身份验证器|身份驗證器|验证器应用|驗證器應用/i
  // Stop before any retry or password fallback. Only a code submitted in
  // this document by this run can justify marking the local authenticator.
  const wrongCode = /\b(?:incorrect|invalid|wrong)\s+code\b|验证码不正确|驗證碼不正確|代码不正确|驗證碼錯誤|验证码错误/i
  if (wrongCode.test(loginSurfaceText) || alerts.some(el => !el.closest(userContent) && wrongCode.test(el.innerText))) {
    const mfa = !chat && (authenticator.test(text) || /^\/(?:mfa-challenge|mfa\/totp)(?:\/|$)/i.test(here.pathname))
    return mfa && guard.submitted.has('totp') ? 'totpRejected' : 'codeRejected'
  }
  const invalidCredential = /^(?:(?:incorrect|invalid|wrong) (?:email(?: address)? (?:or|and) password|username or password|password|credentials)|(?:your |the )?password (?:is (?:incorrect|invalid|wrong)|isn['’]t correct)|(?:邮箱或密码|电子邮件或密码|账号或密码|密码)(?:不正确|错误|有误)|(?:電子郵件或密碼|密碼)(?:不正確|錯誤))[.!。！]?$/i
  if (!chat && alerts.some(el => !el.closest(userContent) && invalidCredential.test(el.innerText.trim()))) return 'credentialRejected'
  const passwordTimedOut = !chat && /^\/log-in\/password\/?$/.test(here.pathname)
    && /^\s*Oops, an error occurred!\s*$/im.test(text) && /^\s*Operation timed out[.!]?\s*$/im.test(text)
  if (!sessionExpired && alerts.some(el => /incorrect|invalid|too many|expired|wrong|unable to|不正确|不正確|无效|無效|错误|錯誤|过期|過期|次数过多/i.test(el.innerText)
    || !passwordTimedOut && /try again/i.test(el.innerText))) return 'rejected'
  if (shown(authScope, '[aria-busy="true"],[role="progressbar"]').length) return 'waiting'

  let stage, field, button, slots
  if (sessionExpired && (button = findLogin())) {
    // This click can just end the expired session via /auth/logout. The
    // guest homepage still needs its own Log in click, once per attempt.
    stage = 'expiredLogin'
  } else if (passwordTimedOut) {
    const retry = controls.filter(el => el.matches('button,a,input[type="submit"]') && /^Try again$/i.test(label(el)))
    if (password || emailField || retry.length > 1) return 'passwordTimeout'
    if (!retry[0] || !enabled(retry[0])) {
      guard.passwordRetryControlDeadline ??= Date.now() + 4000
      return Date.now() < guard.passwordRetryControlDeadline ? 'waiting' : 'passwordTimeout'
    }
    delete guard.passwordRetryControlDeadline
    stage = 'retryPassword'
    button = retry[0]
  }
  const retryableMenuAction = new Set(['showSidebar', 'showVerificationSidebar', 'openAccountMenu', 'openWorkspaceMenu', 'openLogoutMenu'])
  const menuReady = action => (guard.menuClicks?.[action]?.count ?? 0) < 4 && Date.now() >= (guard.menuClicks?.[action]?.after ?? 0)
  // Keep account changes in ChatGPT's own switcher. Adding an account can
  // free one slot only if the switcher and the confirmation agree on both IDs.
  if (chat && here.pathname === '/' && request.useAccountSwitcher) {
    const refundLogout = request.desktopRefund && guard.submitted.has('cancelCapacity') && !guard.submitted.has('confirmSignOut')
    const capacityButton = el => /^(?:Log out and continue(?: to sign in)?|退出(?:登录)?并继续(?:登录)?|登出並繼續(?:登入)?)$/i.test(label(el))
    const limitDialogs = dialogs.filter(dialog => !dialog.closest(userContent) && shown(dialog, 'button,[role="button"]').some(capacityButton))
    const logoutPrompt = /\b(?:log|sign)\s*out\b|account limit|退出登录|登出|账[户号](?:数量)?(?:已达|达到)上限|帳[戶號](?:數量)?(?:已達|達到)上限/i
    if (request.reauthenticateSameAccount && (limitDialogs.length || dialogs.some(dialog => !dialog.closest(userContent)
      && (logoutPrompt.test(dialog.innerText) || shown(dialog, 'button,a,[role="button"]').some(el => logoutPrompt.test(label(el))))))) return 'reauthAccountSelection'
    if (limitDialogs.length) {
      if (limitDialogs.length !== 1 || !guard.submitted.has('addAccount') || !guard.logoutAccount) return 'accountLimit'
      if (guard.submitted.has('confirmSignOut')) return 'waiting'
      if (request.confirmedSignOut) return 'accountLimit'
      const actions = shown(limitDialogs[0], 'button,[role="button"]').filter(el => !el.closest(userContent))
      const choices = actions.map(el => ({ el, email: loginAccountEmail(el) })).filter(choice => choice.email)
      const active = choices.filter(choice => choice.email === guard.logoutAccount.current)
      const other = choices.filter(choice => choice.email === guard.logoutAccount.other)
      if (choices.length !== 2 || active.length !== 1 || other.length !== 1) return 'accountLimit'
      const selected = el => el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true'
      const signOut = other[0].el
      if (request.desktopRefund) {
        // "Log out and continue" can strand this instance on /auth/logout.
        // Leave the capacity prompt and use the per-email menu in this document.
        if (refundLogout) return 'waiting'
        const cancel = actions.filter(el => /^(?:Cancel|取消)$/i.test(label(el)))
        if (dialogs.length !== 1 || cancel.length !== 1 || cancel[0].href) return 'accountLimit'
        // ChatGPT puts Cancel in the same form as the logout submitter.
        // Only an explicit, non-submitting button inside this dialog is safe.
        const control = cancel[0]
        if (control.form && (!control.matches('button[type="button"]') || !limitDialogs[0].contains(control.form) ||
          !control.form.contains(control) || control.hasAttribute('formaction'))) return 'accountLimit'
        stage = 'cancelCapacity'
        button = control
      } else if (!selected(signOut)) {
        stage = 'selectSignOut'
        button = signOut
      } else {
        const confirm = actions.filter(capacityButton)
        if (confirm.length !== 1 || selected(active[0].el)) return 'accountLimit'
        stage = 'confirmSignOut'
        button = confirm[0]
      }
    }
    if (request.switchSettling && !stage) return 'waiting'
    const navButtons = shown(document, 'button').filter(el => !el.closest(userContent))
    const sidebar = navButtons.find(sidebarTrigger)
    const profile = navButtons.find(el => enabled(el) && profileTrigger(el))
    const navigationScope = authScope === document || request.reauthenticateSameAccount && dialogs.length === 1 && profile && authScope.contains(profile) && !emailField
    if (!stage && request.verifyingSwitch && !emailField && (!request.reauthenticateSameAccount || navigationScope)) {
      if (profile) stage = 'settings'
      else if (sidebar && menuReady('showVerificationSidebar')) {
        stage = 'showVerificationSidebar'
        button = sidebar
      } else return 'waiting'
    } else if (!stage && (!request.openedLogin || refundLogout) && !request.verifyingSwitch && (profile || guard.menuClicks?.openAccountMenu) && navigationScope) {
      const menus = shown(document, '[role="menu"]').filter(el => !el.closest(userContent)).map(menu =>
        shown(menu, '[role="menuitem"],[role="menuitemradio"]').filter(item => item.closest('[role="menu"]') === menu))
      const isAddAccount = el => /^(?:Add account|添加账号|添加账户|新增帳[戶號])$/i.test(label(el))
      const isLogOut = el => /^(?:Log out|退出登录|登出)$/i.test(label(el))
      const submenus = menus.filter(entries => entries.some(isAddAccount) || !entries.some(isLogOut) && entries.some(loginAccountEmail))
      const submenu = submenus[0]
      if (refundLogout && guard.menuClicks?.openLogoutMenu) {
        const triggers = menus.flat().filter(isLogOut)
        if (triggers.length !== 1) return 'accountLimit'
        const trigger = triggers[0]
        const id = trigger.getAttribute('aria-controls')
        if (!id || trigger.getAttribute('aria-expanded') !== 'true') return 'waiting'
        const targets = menus.filter(entries => entries[0]?.closest('[role="menu"]')?.getAttribute('id') === id)
        if (targets.length !== 1) return 'accountLimit'
        // The same submenu includes "Log out of all accounts". Only accept
        // the two exact, individually named actions for the verified pair.
        const named = targets[0].filter(el => label(el).includes('@') || el.getAttribute('aria-label')?.includes('@'))
        const matches = (el, address) => {
          const text = label(el).trim().toLowerCase()
          return !el.href && !el.form && enabled(el) && loginAccountEmail(el) === address &&
            [`log out of ${address}`, `退出登录 ${address}`, `登出 ${address}`].includes(text)
        }
        const pair = guard.logoutAccount
        if (!pair || named.length !== 2 || !named.some(el => matches(el, pair.current))) return 'accountLimit'
        button = named.find(el => matches(el, pair.other))
        if (!button || pair.other === email || pair.current === email) return 'accountLimit'
        stage = 'confirmSignOut'
      } else if (submenu && guard.menuClicks?.openWorkspaceMenu) {
        const choices = submenu.map(el => ({ el, email: loginAccountEmail(el), current: el.getAttribute('aria-current') === 'true' })).filter(choice => choice.email)
        const accounts = choices.filter(choice => choice.email === email)
        if (refundLogout) {
          const pair = guard.logoutAccount
          if (!pair || submenus.length !== 1 || !submenu.some(isAddAccount) || choices.length !== 2 || accounts.length ||
            !choices.some(choice => choice.current && choice.email === pair.current) ||
            !choices.some(choice => !choice.current && choice.email === pair.other)) return 'accountLimit'
          const triggers = menus.flat().filter(isLogOut)
          if (triggers.length !== 1) return 'accountLimit'
          button = triggers[0]
          // The plain Log out item gains a submenu once account data loads.
          if (button.getAttribute('aria-haspopup') !== 'menu') return 'waiting'
          stage = 'openLogoutMenu'
        } else if (request.reauthenticateSameAccount) {
          const add = submenu.filter(isAddAccount)
          const unverified = submenu.some(el => !loginAccountEmail(el) && (label(el).includes('@') || el.getAttribute('aria-label')?.includes('@')))
          if (submenus.length !== 1 || unverified || choices.length !== 1 || add.length !== 1) return 'reauthAccountSelection'
          if (!accounts.length) return 'mismatch'
          if (!choices[0].current && choices[0].el.hasAttribute('aria-current')) return 'reauthAccountSelection'
          // ChatGPT can mark the workspace as current without marking its
          // account. Read the current email in settings, then inspect the menu again.
          if (!choices[0].current && !request.verifiedReauthCurrent) stage = 'checkReauthCurrent'
          else {
            stage = 'addAccount'
            button = add[0]
          }
        } else if (accounts.length > 1) return 'unknown'
        else if (accounts[0]?.current) {
          stage = 'settings'
        } else if (accounts.length === 1) {
          stage = 'switchAccount'
          button = accounts[0].el
        } else {
          const active = choices.filter(choice => choice.current)
          guard.logoutAccount = choices.length === 2 && choices[0].email !== choices[1].email && active.length === 1
            ? { current: active[0].email, other: choices.find(choice => !choice.current).email }
            : undefined
          const add = submenu.filter(isAddAccount)
          if (add.length !== 1) return choices.length === 2 ? 'accountLimit' : 'unknown'
          stage = 'addAccount'
          button = add[0]
        }
      } else {
        const options = menus.find(entries => entries.some(el => /^(?:Settings|设置|設定)$/i.test(label(el))) && entries.some(isLogOut))
        if (options) {
          const submenus = options.filter(el => el.getAttribute('aria-haspopup') === 'menu' && !isLogOut(el) && !/^(?:Help|帮助|說明)$/i.test(label(el)))
          const accounts = submenus.filter(el => label(el).includes('\n') || /^(?:Switch account|切换账号|切換帳戶)$/i.test(label(el)))
          const workspace = (accounts.length ? accounts : submenus)
          if (workspace.length !== 1) return 'unknown'
          if (!menuReady('openWorkspaceMenu')) return 'waiting'
          stage = 'openWorkspaceMenu'
          button = workspace[0]
        } else if (profile && profile.getAttribute('aria-expanded') !== 'true' && menuReady('openAccountMenu')) {
          stage = 'openAccountMenu'
          button = profile
        } else if (profile || !emailField) {
          return 'waiting'
        }
      }
    } else if (!stage && !emailField && (!request.openedLogin || refundLogout) && sidebar && authScope === document && menuReady('showSidebar')) {
      stage = 'showSidebar'
      button = sidebar
    }
  }
  const codeField = el => el.autocomplete === 'one-time-code' || /^(?:code|otp|totp|verification_code)$/i.test(el.name)
  const digitSlot = el => el.maxLength === 1 && ['text', 'tel', 'number'].includes(el.type)
  const code = fields.find(codeField) || fields.find(digitSlot)
  const emailVerification = !chat && /^\/email-verification\/?$/.test(here.pathname)
  const signupCopy = /create your account|创建你的账户|创建您的账号|创建你的账号/i.test(text)
  const inboxChallenge = /check your (?:email|inbox)|enter the verification code we just sent|验证码[已就]?发送|请查收(?:邮件|邮箱)/i.test(loginSurfaceText)
  const passwordOptionLabel = /^(?:OR\s+)?(?:Use (?:a |your )?password(?: instead)?|(?:Continue|Log in|Sign in) with (?:a |your )?password(?: instead)?|Password|使用密码(?:登录)?|改用密码|使用密碼(?:登入)?|密码登录)$/i
  const resetPassword = /reset password|forgot(?: your)? password|忘记密码|忘記密碼|重设密码|重設密碼/i
  const passwordOptions = request.offerPassword && (!chat || chatLoginSurface) ? controls.filter(el => {
    if (!enabled(el) || el.type === 'reset') return false
    const captions = [
      el.getAttribute('aria-label'),
      el.matches('input[type="submit"]') ? el.value : el.innerText,
      el.value,
      label(el),
    ].map(value => String(value || '').trim().replace(/\s+/g, ' ')).filter(Boolean)
    if (captions.some(caption => resetPassword.test(caption))) return false
    if ((el.name === 'intent' || el.name === '__intent__') && String(el.value || '').toLowerCase() === 'password') return true
    return captions.some(caption => passwordOptionLabel.test(caption))
  }) : []
  if (stage) {
    if (button && !enabled(button)) return 'waiting'
  } else if (emailVerification && signupCopy) {
    // A fresh login can return to this copy even after the selected email was submitted.
    if (!request.restartedLogin) stage = 'restartLogin'
    else if (request.confirmedEmail && request.offerPassword && !request.openedPasswordLogin) stage = 'openPasswordLogin'
    else return 'signup'
  } else if (password && (!chat || chatLoginSurface)) {
    const purposes = (password.autocomplete || '').split(/\s+/)
    const sharedEntry = /^\/log-in-or-create-account\/?$/.test(here.pathname) && purposes.includes('current-password')
    if (!chat && !/^(?:\/u)?\/(?:log-?in|sign-?in)(?:\/|$)/i.test(here.pathname) && here.pathname !== '/password' && !sharedEntry) return 'unknown'
    if (purposes.includes('new-password') || fields.filter(el => el.type === 'password').length !== 1) return 'unknown'
    stage = 'password'
    field = password
  } else if (passwordOptions.length === 1) {
    stage = 'usePassword'
    button = passwordOptions[0]
  } else if (emailVerification || inboxChallenge || !chat && (/email[-_/]?(?:verification|otp)|verify[-_]?email|sms/.test(here.pathname) || /check your (?:email|inbox)|(?:code|message).{0,40}(?:sent|emailed)|(?:send|sent|emailed).{0,45}code|text message|SMS code|邮箱验证码|邮件.{0,20}验证码|短信验证码/i.test(text))) {
    // The email code form can render before Continue with password is ready.
    if (request.offerPassword && !signupCopy) {
      if (passwordOptions.length > 1) return 'emailCode'
      if (emailVerification || inboxChallenge) {
        guard.passwordOptionDeadline ??= Date.now() + 20_000
        if (Date.now() < guard.passwordOptionDeadline) return 'waiting'
      }
      if (inboxChallenge && (here.origin === 'https://auth.openai.com' || chat)) stage = 'openPasswordLogin'
      else return 'emailCode'
    } else {
      return 'emailCode'
    }
  } else if (!chat && code) {
    if (!authenticator.test(text) && !/\/mfa\/totp(?:\/|$)|\/mfa-challenge(?:\/|$)/i.test(here.pathname)) return 'external'
    if (code.maxLength === 1) {
      slots = fields.filter(el => el.form === code.form && digitSlot(el))
      if (!code.form || slots.length !== 6 || fields.some(el => el.form === code.form && ['text', 'tel', 'number', 'password'].includes(el.type) && !slots.includes(el) && !el.readOnly && !emailInput(el))) return 'external'
      if (slots.some(el => el.readOnly || !enabled(el))) return 'waiting'
    }
    stage = 'totp'
    field = slots ? slots[0] : code
  } else if (emailField && !emailField.readOnly && (!chat || here.pathname.startsWith('/auth/login') || authScope !== document)) {
    stage = 'email'
    field = emailField
  } else if (!chat && (button = findControl(/^(?:Authenticator app|Authentication app|身份验证器(?:应用)?|身份驗證器(?:應用)?)$/i))) {
    stage = 'chooseAuthenticator'
  } else if ((guestChooser || !chat && /^\/(?:log-?in(?:-or-create-account)?|choose[-_](?:an[-_])?account|select[-_](?:an[-_])?account|u\/login)(?:\/|$)/i.test(here.pathname))) {
    const anotherAccountPattern = /^(?:(?:Log in (?:to|with)|Use) another account|使用其他(?:账户|账号|帳戶|帳號)(?:登录|登入)?|登录其他账号)$/i
    const createAccountPattern = /^(?:Create (?:an )?account|Sign up|创建账号|创建账户|建立帳戶|注册|註冊)$/i
    const cards = shown(authScope, 'button[name="session_id"],[role="option"]').filter(el => !el.closest(userContent))
    const accountChoices = [...controls, ...cards]
      .filter((el, index, all) => all.indexOf(el) === index && enabled(el) && !el.closest(userContent)
        && !anotherAccountPattern.test(label(el).replace(/\s+/g, ' ')) && !createAccountPattern.test(label(el).replace(/\s+/g, ' ')))
      .map(el => ({ el, email: loginAccountEmail(el) }))
      .filter(choice => choice.email)
    const matches = accountChoices.filter(choice => choice.email === email)
    if (matches.length === 1) {
      stage = 'selectAccount'
      button = matches[0].el
    } else if (matches.length > 1) {
      return 'unknown'
    } else if ((button = findControl(anotherAccountPattern))) {
      stage = 'anotherAccount'
    } else if (guestChooser) {
      // Welcome back and /auth/login can show just Log in and Sign up.
      // Leave disabled or incomplete account choices alone while they load.
      const hasChoices = cards.length || accountChoices.length || controls.some(el =>
        label(el).includes('@') || el.getAttribute('aria-label')?.includes('@') || anotherAccountPattern.test(label(el)))
      if (hasChoices || !(button = findLogin())) return 'waiting'
      stage = 'login'
    }
  } else if (chat && !profileMenu && (button = findLogin())) {
    stage = 'login'
  } else if (chat && here.pathname === '/' && !settings) {
    // A collapsed sidebar can hide the account menu. Open it so the menu,
    // followed by account settings, can confirm the current session.
    if (authScope !== document || emailField || request.useAccountSwitcher && !request.verifyingSwitch) return 'waiting'
    if (profileMenu) stage = 'settings'
    else if ((button = controls.find(sidebarTrigger)) && menuReady('showVerificationSidebar')) stage = 'showVerificationSidebar'
    else return 'waiting'
  } else {
    return 'waiting'
  }

  let form = field?.form
  let companion, missingPasswordIdentity = false
  if (boundPassword && stage !== 'password') return 'unknown'
  if (field) {
    if (!form || !enabled(field) || field.readOnly) return 'waiting'
    const submitters = shown(form, 'button,input[type="submit"]').filter(el => el.form === form)
    if (boundPassword) {
      const loginButtons = submitters.filter(el => el.type === 'submit' && (!el.name || el.name === 'intent' && el.value === 'validate')
        && /^(?:Continue|Log in|Sign in|继续|繼續|登录|登入|登錄)$/i.test(label(el)))
      if (loginButtons.length !== 1 || !form.contains(field) || !form.contains(loginButtons[0]) ||
        fields.some(input => input !== field && input.form === form && !input.readOnly && !['submit', 'button', 'checkbox'].includes(input.type))) return 'unknown'
      button = loginButtons[0]
    } else {
      button = submitters.find(el => /^(?:Continue|Next|Log in|Login|Sign in|Verify(?: code)?|Submit|继续|繼續|下一步|登录|登入|登錄|验证|驗證|确认|確認)$/i.test(label(el)))
    }
    if (!button && !slots) return 'waiting'
    if (stage === 'password') {
      companion = fields.find(el => el.form === form && emailInput(el) && enabled(el) && !el.readOnly)
    }
    if (stage === 'password' || stage === 'totp') {
      const area = form.closest('main,[role="dialog"]') || document.body
      // The password page can display its account in an unnamed, read-only
      // text input. Its explicitly associated label identifies that value.
      const labelledReadOnlyEmail = input => {
        if (stage !== 'password' || input.form !== form || input.type !== 'text' || !input.readOnly || input.closest(userContent) || !visible(input)) return false
        const ids = input.getAttribute('aria-labelledby')?.trim()
        const labels = ids ? ids.split(/\s+/).map(id => document.getElementById(id)) : Array.from(input.labels || [])
        const caption = labels.map(node => node?.innerText || node?.textContent || '').join(' ').trim().replace(/\s+/g, ' ')
        return /^(?:e-?mail(?: address)?|(?:电子邮件|電子郵件|电子邮箱|電子郵箱|邮箱|郵箱|電郵)(?:地址)?)[:：]?$/i.test(caption)
      }
      // Keep complete tokens. An ASCII substring match would discard a non-ASCII
      // prefix in another account's address before comparing it to the selection.
      const names = area.innerText.split(/[\s<>]+/u).filter(value => value.includes('@'))
      if (names.some(name => name.toLowerCase() !== email)) return 'mismatch'
      let identified = boundPassword ? area.innerText.split('\n').some(line => line.trim().toLowerCase() === email) : names.length > 0
      for (const input of new Set([...form.elements, ...fields])) {
        if (input === companion && ownPartial(input)) continue
        const labelledAccount = labelledReadOnlyEmail(input)
        if (!labelledAccount && !emailInput(input)) continue
        const value = input.value?.trim()
        if (!value || !labelledAccount && !exactEmail.test(value)) continue
        if (value.toLowerCase() !== email) return 'mismatch'
        // A visible username for a different form can reveal a conflict. Only
        // a control owned by this password form can identify its account.
        if (stage !== 'password' || input.form === form && (!boundPassword || visible(input) && input.type !== 'hidden' && !input.closest(userContent))) identified = true
      }
      // Never send a standalone password to an unidentified account, even
      // after an earlier email step. MFA pages commonly omit the identity;
      // for those, require our confirmed email/password progression in this tab.
      if (!identified && !companion) {
        if (stage === 'password') missingPasswordIdentity = true
        else if (!request.confirmedEmail) return 'unknown'
      }
    }
    if (stage === 'email' && field.value && !ownPartial(field) && field.value.trim().toLowerCase() !== email) return 'mismatch'
  }
  const sameSlots = (left, right) => left?.length === right?.length && (!left || left.every((node, i) => node === right[i]))
  const filling = guard.fill
  if (filling?.stage === 'totp' && filling.complete && stage !== 'totp') guard.submitted.add('totp')
  if (filling && !guard.submitted.has(filling.stage)
    && (filling.stage !== stage || filling.form !== form || filling.field !== field || filling.companion !== companion || !sameSlots(filling.slots, slots))) {
    if (filling.edited) return 'interrupted'
    guard.fill = undefined
  }
  if (button?.href) {
    const link = new URL(button.href, here)
    const keepTab = stage === 'retryPassword' || stage === 'usePassword'
    const target = button.target || (keepTab && document.querySelector('base[target]')?.target)
    if (!official(link) || !firstPartyLogin(link) || (target && target !== '_self')) return 'external'
    if (keepTab && button.hasAttribute('download')) return stage === 'retryPassword' ? 'passwordTimeout' : 'external'
    if (stage === 'usePassword' && emailVerification && link.origin === here.origin && /^\/create-account\/password\/?$/.test(link.pathname)) {
      if (request.restartedLogin) return 'signupPassword'
      stage = 'restartLogin'
    } else if (unsafePath(link.pathname)) return 'external'
  }
  form ||= button?.form
  if (form) {
    const action = new URL(button?.hasAttribute('formaction') ? button.formAction : form.action || here.href, document.baseURI)
    const target = button?.getAttribute('formtarget') || form.target || document.querySelector('base[target]')?.target
    const method = button?.getAttribute('formmethod') || form.method
    const emailHandoff = stage === 'email' && chat && action.origin === 'https://auth.openai.com'
    if (!official(action) || !firstPartyLogin(action) || (action.origin !== here.origin && !emailHandoff) || unsafePath(action.pathname) || (target && target !== '_self')) return 'unknown'
    if (boundPassword) {
      const destination = new URL(form.action || here.href, document.baseURI)
      const formTarget = form.target || document.querySelector('base[target]')?.target
      if (!official(destination) || destination.origin !== here.origin || destination.pathname !== here.pathname ||
        form.method.toLowerCase() !== 'post' || (formTarget && formTarget !== '_self') || action.pathname !== here.pathname) return 'unknown'
    }
    if (stage === 'retryPassword' && button.type === 'submit' && [...form.elements].some(el => el.type === 'password' || /^password$/i.test(el.name) || codeField(el))) return 'passwordTimeout'
    // Native GET submission would include credentials in history and request logs.
    if ((stage === 'password' || stage === 'totp') && method.toLowerCase() !== 'post') return 'unknown'
  }
  if (stage === 'password') {
    if (guard.passwordIdentityDeadline !== undefined && Date.now() >= guard.passwordIdentityDeadline) return 'passwordIdentity'
    if (missingPasswordIdentity) {
      // A client-rendered password page may attach its account after its form.
      // Only wait after the email step, on a validated form, before any typing.
      if (!request.confirmedEmail || !request.offerPassword || request.stage || guard.fill?.stage === 'password') return 'passwordIdentity'
      guard.passwordIdentityDeadline ??= Date.now() + 6000
      return 'waiting'
    }
    delete guard.passwordIdentityDeadline
  }
  if (!request.stage) {
    guard.plan = { stage, form, field, companion, button, slots }
    return stage
  }
  if (stage !== request.stage) return 'changed'
  const plan = guard.plan
  if (!plan || plan.stage !== stage || plan.form !== form || plan.field !== field || plan.companion !== companion || plan.button !== button || !sameSlots(plan.slots, slots)) return 'changed'
  if (guard.submitted.has(stage)) return 'submitted'
  if (stage === 'settings' || stage === 'checkReauthCurrent') {
    guard.submitted.add(stage)
    location.assign('https://chatgpt.com/settings/account')
    return 'submitted'
  }
  if (stage === 'totp' && request.expires - Date.now() < 3000) return guard.fill?.stage === stage ? 'authenticator' : 'waiting'
  if (field) {
    if (slots && !/^\d{6}$/.test(request.value)) return 'authenticator'
    const entries = slots ? slots.map((node, i) => [node, request.value[i]])
      : companion ? [[companion, request.email], [field, request.value]] : [[field, request.value]]
    const matches = (node, value) => emailInput(node) ? node.value.trim().toLowerCase() === value.toLowerCase() : node.value === value
    if (guard.fill?.stage !== stage) {
      if (entries.some(([node, value]) => !value || (node.value && !matches(node, value)))) {
        return stage === 'totp' ? 'waiting' : 'interrupted'
      }
      guard.fill = { stage, form, field, companion, slots, retry: request.retry, index: 0, written: '', node: null, complete: false }
    }
    const fill = guard.fill
    for (let i = 0; i < fill.index; i++) {
      if (!matches(...entries[i])) {
        if (stage === 'totp') {
          delete guard.fill
          return 'waiting'
        }
        return 'interrupted'
      }
    }
    while (fill.index < entries.length) {
      const [node, value] = entries[fill.index]
      if (!fill.node && matches(node, value)) {
        fill.index++
        continue
      }
      if (node.value !== fill.written || !value.startsWith(fill.written)) {
        if (stage === 'totp') {
          delete guard.fill
          return 'waiting'
        }
        return 'interrupted'
      }
      if (!fill.node) {
        fill.node = node
        // Focus stays inside this document. Site focus handlers may change the field.
        if (!boundPassword) node.focus({ preventScroll: true })
        if (guard.interrupted || !node.isConnected || node.value !== fill.written) return guard.interrupted || 'interrupted'
      }
      if (boundPassword && location.href !== request.passwordPageURL) return 'passwordPageChanged'
      const char = boundPassword ? null : String.fromCodePoint(value.codePointAt(fill.written.length))
      const next = boundPassword ? value : fill.written + char
      fill.edited = true
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(node, next)
      fill.written = next
      fill.complete = next === value && fill.index === entries.length - 1
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: boundPassword ? 'insertReplacementText' : 'insertText', data: char }))
      if (guard.submitted.has(stage)) return 'submitted'
      if (boundPassword && location.href !== request.passwordPageURL) return 'passwordPageChanged'
      if (stage === 'totp' && fill.complete && !node.isConnected) return 'submitted'
      if (guard.interrupted || !node.isConnected || node.value !== next) return guard.interrupted || 'interrupted'
      if (next !== value) return 'typing'
      fill.index++
      fill.node = null
      fill.written = ''
      node.dispatchEvent(new Event('change', { bubbles: true }))
      if (guard.submitted.has(stage) || (fill.complete && !button)) return 'submitted'
      return slots && !fill.complete ? 'typing' : 'filled'
    }
    fill.complete = true
    if (!button) return 'submitted'
  }
  if (stage === 'restartLogin') {
    chrome.runtime.sendMessage({ type: 'keypouch-login-submitted', id: guard.id, stage, retry: request.retry }).catch(() => {})
    location.assign(request.loginEntry)
    return 'submitted'
  }
  if (stage === 'openPasswordLogin') {
    const next = new URL('/log-in/password', here.origin === 'https://auth.openai.com' ? here.origin : 'https://auth.openai.com')
    const authPage = here.searchParams.get('auth_page')
    if (authPage && /^[\w.-]{1,200}$/.test(authPage)) next.searchParams.set('auth_page', authPage)
    guard.submitted.add(stage)
    chrome.runtime.sendMessage({ type: 'keypouch-login-submitted', id: guard.id, stage, retry: request.retry }).catch(() => {})
    location.assign(next.href)
    return 'submitted'
  }
  if (!enabled(button)) return 'waiting'
  if (form) {
    // A password choice can be a separate action inside the email-code form.
    if (stage === 'usePassword') button.formNoValidate = true
    const validate = stage !== 'usePassword' || button.type === 'submit' && !button.formNoValidate && !form.noValidate
    if (validate && !form.checkValidity()) return 'unknown'
  }
  if (guard.interrupted) return guard.interrupted
  if (boundPassword && location.href !== request.passwordPageURL) return 'passwordPageChanged'
  if (retryableMenuAction.has(stage)) {
    // ChatGPT can render menu controls before attaching their handlers.
    const clicks = guard.menuClicks ??= {}
    clicks[stage] = { count: (clicks[stage]?.count ?? 0) + 1, after: Date.now() + 1000 }
    if (stage === 'openAccountMenu') {
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }))
    } else if (stage === 'openLogoutMenu' || request.reauthenticateSameAccount && stage === 'openWorkspaceMenu' && clicks[stage].count % 2 === 1) {
      // The account submenu opens after hovering its parent item.
      const rect = button.getBoundingClientRect()
      button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }))
    } else {
      button.click()
    }
    return 'waiting'
  }
  if (stage === 'retryPassword' || stage === 'restartLogin') {
    // Navigation can destroy the document before the script returns.
    chrome.runtime.sendMessage({ type: 'keypouch-login-submitted', id: guard.id, stage, retry: request.retry }).catch(() => {})
    if (stage === 'restartLogin') {
      // Start a fresh login without the registration link's auth_page.
      location.assign(request.loginEntry)
      return 'submitted'
    }
  } else {
    guard.submitted.add(stage)
    if (stage === 'cancelCapacity') delete guard.menuClicks
  }
  button.click()
  return stage === 'totp' ? 'totpSubmitted' : 'submitted'
}

function officialTab(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password && (url.origin === 'https://auth.openai.com' || url.origin === 'https://chatgpt.com')
  } catch { return false }
}

function pause(signal, milliseconds) {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    if (signal?.aborted) finish()
    else signal?.addEventListener('abort', finish, { once: true })
  })
}

async function waitForRedirectRetry(tabId, signal, waiting, timeout, onRedirectStalled) {
  const expiry = AbortSignal.timeout(timeout)
  const expire = () => waiting.abort('redirectStalled')
  const stop = () => waiting.abort('interrupted')
  const removed = closed => { if (closed === tabId) waiting.abort('unavailable') }
  const activated = tab => { if (tab.tabId === tabId) stop() }
  expiry.addEventListener('abort', expire, { once: true })
  signal?.addEventListener('abort', stop, { once: true })
  chrome.tabs.onRemoved.addListener(removed)
  chrome.tabs.onActivated.addListener(activated)
  try {
    // Bringing the login tab forward during the pause hands it to the user.
    if (signal?.aborted || (await chrome.tabs.get(tabId)).active) stop()
    const retry = !waiting.signal.aborted && await onRedirectStalled(waiting.signal)
    if (waiting.signal.aborted) return waiting.signal.reason
    return retry ? null : 'redirectStalled'
  } finally {
    expiry.removeEventListener('abort', expire)
    signal?.removeEventListener('abort', stop)
    chrome.tabs.onRemoved.removeListener(removed)
    chrome.tabs.onActivated.removeListener(activated)
  }
}

// Keep the wait bound to the exact document so user input or navigation can
// stop it immediately. The extension worker times it even when this tab is hidden.
function waitForInput({ id, delay }) {
  const guard = globalThis.__antKeyPouchLogin
  const here = new URL(location.href)
  if (window !== window.top || here.username || here.password ||
    !['https://chatgpt.com', 'https://auth.openai.com'].includes(here.origin) || guard?.id !== id) return 'changed'
  const state = () => guard.interrupted || (guard.events.signal.aborted ? 'interrupted' : 'ready')
  const initial = state()
  if (initial !== 'ready') return initial
  return new Promise(resolve => {
    const cleanup = new AbortController()
    const finish = outcome => {
      cleanup.abort()
      resolve(outcome)
    }
    const options = { signal: cleanup.signal }
    guard.events.signal.addEventListener('abort', () => finish(state()), options)
    window.addEventListener('pagehide', () => finish('changed'), options)
    chrome.runtime.sendMessage({ type: 'keypouch-login-delay', delay }).then(
      ready => finish(ready === true ? state() : 'unavailable'),
      () => finish('unavailable'),
    )
  })
}

async function executeLoginScript(tabId, target, payload, func = loginPage) {
  const [answer] = await chrome.scripting.executeScript({
    target: { tabId, ...target }, world: 'ISOLATED', injectImmediately: true, func, args: [payload],
  })
  if (answer?.frameId !== 0 || !answer.documentId || target.documentIds && !target.documentIds.includes(answer.documentId)) throw new Error('Document unavailable')
  return answer
}

async function submitSelectedPassword(tabId, documentId, account, email, signal) {
  if (typeof documentId !== 'string' || !documentId.trim() || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(email)) return result('unavailable')
  const id = crypto.randomUUID()
  const target = { documentIds: [documentId] }
  let address
  const run = async (action = {}) => {
    if (signal?.aborted) return 'interrupted'
    const tab = await chrome.tabs.get(tabId)
    if (tab.active || tab.pendingUrl || !officialTab(tab.url)) return 'passwordPageChanged'
    const url = new URL(tab.url)
    if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/log-in/password' || address && tab.url !== address) return 'passwordPageChanged'
    address = tab.url
    if (signal?.aborted) return 'interrupted'
    const answer = await executeLoginScript(tabId, target, { id, email, passwordPageURL: address, redirectPages: [], ...action })
    return answer.result
  }
  const handoff = reason => {
    if (reason === 'credentialRejected') return result('rejected')
    return result(reason !== 'success' && Object.hasOwn(messages, reason) ? reason : 'unknown')
  }
  try {
    // Confirm the selected document and its account before accessing the saved password.
    const stage = await run()
    if (stage !== 'password') return handoff(stage)
    if (signal?.aborted) return result('interrupted')
    const password = account.password
    if (typeof password !== 'string' || !password) return result('passwordRequired')
    const action = { stage: 'password', value: password }
    let outcome = await run(action)
    if (outcome === 'filled') outcome = await run(action)
    return outcome === 'submitted' ? result('passwordSubmitted') : handoff(outcome)
  } catch {
    return result(signal?.aborted ? 'interrupted' : 'passwordPageChanged')
  } finally {
    if (address) void executeLoginScript(tabId, target, { id, end: true }).catch(() => {})
  }
}

export async function loginToChatGPT(tabId, account, signal, getCurrentCode, {
  useAccountSwitcher = false, desktopRefund = false, reauthenticateSameAccount = false, onRedirectStalled, passwordPageDocumentId, helpWindowId,
} = {}) {
  const email = account?.email?.trim()
  const help = helpWindowId !== undefined
  if (!Number.isInteger(tabId) || (help ? !Number.isInteger(helpWindowId) : !email)) return result('unavailable')
  if (passwordPageDocumentId !== undefined) return submitSelectedPassword(tabId, passwordPageDocumentId, account, email, signal)
  const id = crypto.randomUUID()
  const helpAttempt = help ? { id } : null
  const submitted = new Map()
  let usedSavedCredential = false, submittedLocalTOTP = false
  let verifiedReauthCurrent = false, reauthEntryDocument
  const finishResult = reason => {
    // Only a signed-in collection can finish Help. Do not report a second
    // ChatGPT login or open ChatGPT settings after a Help Center challenge.
    if (help) {
      if (reason === 'success' || reason === 'deviceLimit') return result('helpUnconfirmed')
      return result(reason === 'credentialRejected' ? 'rejected' : reason)
    }
    if (reason === 'deviceLimit') {
      if (!confirmedEmail && !usedSavedCredential && !submitted.has('selectAccount') && !submitted.has('switchAccount')) {
        return result('deviceLimitUnverified')
      }
      // Choosing a saved account or submitting only its address can also
      // reach this screen. Only a submitted credential supports a receipt.
      return { ...result(reason), ...(usedSavedCredential && { verdict: 'success' }), deviceLimit: true }
    }
    const outcome = result(reason === 'credentialRejected' ? 'rejected' : reason)
    if (reauthenticateSameAccount && reason === 'success') {
      outcome.message = usedSavedCredential ? '已在 ChatGPT 官网重新登录并核对账号邮箱。' : 'ChatGPT 官网沿用了现有会话，已核对绑定账号邮箱。'
    }
    if (usedSavedCredential) {
      if (reason === 'success') outcome.verdict = submittedLocalTOTP ? 'totp_verified' : 'success'
      if (reason === 'credentialRejected') outcome.verdict = 'rejected'
      if (reason === 'totpRejected') outcome.verdict = 'totp_rejected'
      if (account.attempt && ['emailCode', 'challenge', 'authenticator'].includes(reason)) outcome.waitForIdentity = true
    }
    return outcome
  }
  let interrupted = false, documentId, confirmedEmail = false, currentCode
  let signOutDocument, logoutPageSince, capacityDocument
  let typing, delay = 0, textGap = false, workerFailures = 0
  let redirectDeadline = 0, redirectRetryUntil = 0, redirectPause, settingsRetry = 0
  let passwordRetries = 0, passwordRetryAfter = 0, retrySequence = 0, confirmedRetry = 0, pendingRetry
  let retryStages = passwordRetryStages, restartDocumentId
  const confirmRetry = retry => {
    if (!pendingRetry || pendingRetry.retry !== retry) return
    const restarting = pendingRetry.stage === 'restartLogin'
    retryStages = restarting ? loginRestartStages : passwordRetryStages
    for (const step of retryStages) {
      if (submitted.get(step) <= pendingRetry.startedAt) submitted.delete(step)
    }
    if (restarting) confirmedEmail = false
    submittedLocalTOTP = false
    confirmedRetry = retry
    pendingRetry = undefined
  }
  const observe = (message, sender) => {
    if (message?.id !== id || sender.tab?.id !== tabId || sender.frameId !== 0) return
    if (message.type === 'keypouch-login-interaction') {
      interrupted = 'interaction'
      redirectPause?.abort(interrupted)
    }
    if (message.type !== 'keypouch-login-submitted') return
    if (message.stage === 'helpLogin') {
      if (helpAttempt?.documentId && sender.documentId === helpAttempt.documentId) helpAttempt.confirmed = true
      return
    }
    if (message.stage === 'retryPassword' || message.stage === 'restartLogin') {
      if (message.stage === pendingRetry?.stage && sender.documentId === pendingRetry.documentId) confirmRetry(message.retry)
      return
    }
    // A same-document navigation or retry can replace the form while an older receipt is in flight.
    if (sender.documentId === documentId && message.retry === confirmedRetry && submitted.has(message.stage)) {
      if (message.stage === 'password' || message.stage === 'totp') usedSavedCredential = true
      if (message.stage === 'totp' && !getCurrentCode) submittedLocalTOTP = true
      if (typing?.stage === message.stage && typing.documentId === sender.documentId) typing = undefined
      if (message.stage === 'email' || message.stage === 'password') confirmedEmail = true
    }
  }
  const stopped = () => signal?.aborted || interrupted
  const stoppedResult = () => result(interrupted || 'interrupted')
  chrome.runtime.onMessage.addListener(observe)
  try {
    let deadline = Date.now() + loginTimeout
    while (true) {
      if (stopped()) return stoppedResult()
      const now = Date.now()
      if (now >= deadline || !help && redirectDeadline && now >= redirectDeadline) {
        if (!redirectDeadline || !onRedirectStalled) break
        redirectRetryUntil ||= now + redirectRetryWindow
        if (now >= redirectRetryUntil) break
        // Keep the same tab, document guards, and submissions across a retry.
        // An OAuth redirect may have followed a POST and must not be reloaded.
        redirectPause = new AbortController()
        const reason = await waitForRedirectRetry(tabId, signal, redirectPause, redirectRetryUntil - now, onRedirectStalled)
        redirectPause = undefined
        if (stopped()) return stoppedResult()
        if (reason) return result(reason)
        const resumedAt = Date.now()
        if (resumedAt >= redirectRetryUntil) break
        deadline = resumedAt + loginTimeout
        redirectDeadline = 0
        delay = 0
      }
      if (!typing) workerFailures = 0
      if (delay && typing && workerFailures < 2) {
        // The surrounding AbortSignal lives in the extension. Ending the run
        // also cancels the document's pending timer through the existing guard.
        const waitLimit = AbortSignal.timeout(delay + 300)
        let onAbort, onWaitLimit
        try {
          const wait = executeLoginScript(tabId, { documentIds: [typing.documentId] }, { id, delay }, waitForInput)
            .then(answer => answer.result, () => 'changed')
          const aborted = new Promise(resolve => {
            onAbort = () => resolve('interrupted')
            signal?.addEventListener('abort', onAbort, { once: true })
            if (stopped()) onAbort()
          })
          const workerTimeout = new Promise(resolve => {
            onWaitLimit = () => resolve('delayFallback')
            waitLimit.addEventListener('abort', onWaitLimit, { once: true })
          })
          const outcome = await Promise.race([wait, aborted, workerTimeout])
          if (stopped()) return stoppedResult()
          if (outcome === 'delayFallback' || outcome === 'unavailable') {
            // Retry transient worker failures, but bound them per field. A hidden
            // picker timer can take a second per character. The async document
            // inspection still runs before each edit, even without a timed gap.
            workerFailures++
            if (outcome === 'unavailable' && !textGap) await pause(signal, delay)
          } else {
            workerFailures = 0
            if (Object.hasOwn(messages, outcome)) return result(outcome)
          }
          if (outcome === 'changed' && typing && !typing.codeEntered) return result('interrupted')
        } finally {
          signal?.removeEventListener('abort', onAbort)
          waitLimit.removeEventListener('abort', onWaitLimit)
        }
      } else if (delay && !textGap) await pause(signal, delay)
      delay = 400
      textGap = false
      if (stopped()) return stoppedResult()
      if (Date.now() >= deadline || !help && redirectDeadline && Date.now() >= redirectDeadline) continue
      const tab = await chrome.tabs.get(tabId)
      const url = tab.pendingUrl || tab.url
      const redirectTab = (help ? [url] : [tab.url, tab.pendingUrl]).some(raw => raw && signInRedirectPages.includes(raw.split(/[?#]/, 1)[0]))
      if (help) {
        // Check the latest tab before timing out. Help's callback and header
        // can still be loading after the OAuth document has gone away.
        if (!redirectTab) redirectDeadline = 0
        else if (redirectDeadline && Date.now() >= redirectDeadline) break
        const step = await checkHelpTab(tab, {
          windowId: helpWindowId, hasAccount: !!email, attempt: helpAttempt,
          redirectTimeout, stopped, execute: executeLoginScript,
        })
        if (stopped()) return stoppedResult()
        if (step === 'waiting') continue
        if (step !== 'auth') return result(step)
      }
      if (!officialTab(url)) {
        if ((!url || url === 'about:blank') && tab.status === 'loading') continue
        return result('external')
      }
      const openedLogin = submitted.has('expiredLogin') || submitted.has('login') || submitted.has('addAccount')
        || reauthenticateSameAccount && submitted.has('email')
      // Add account can start loading the email page while the old homepage
      // still handles injections. Leave that navigation to ChatGPT.
      if (reauthenticateSameAccount && openedLogin && (tab.pendingUrl || tab.status === 'loading')) continue
      const checkingReauthCurrent = reauthenticateSameAccount && !openedLogin && submitted.has('checkReauthCurrent')
      const info = { id, redirectPages: signInRedirectPages, retry: confirmedRetry, retryStages, reauthenticateSameAccount, openedLogin, checkingReauthCurrent, verifiedReauthCurrent, help }
      if (redirectTab) redirectDeadline ||= Date.now() + redirectTimeout
      else {
        const switchedAt = submitted.get('switchAccount')
        Object.assign(info, {
          email, confirmedEmail,
          desktopRefund: desktopRefund && useAccountSwitcher && !reauthenticateSameAccount && !help,
          offerPassword: !!account.password && !submitted.has('password'), useAccountSwitcher: useAccountSwitcher || reauthenticateSameAccount,
          restartedLogin: submitted.has('restartLogin'),
          openedPasswordLogin: submitted.has('openPasswordLogin'),
          confirmedSignOut: useAccountSwitcher && !reauthenticateSameAccount && submitted.has('confirmSignOut'),
          verifyingSwitch: reauthenticateSameAccount ? openedLogin && !!reauthEntryDocument && documentId !== reauthEntryDocument
            : useAccountSwitcher && (switchedAt !== undefined || confirmedEmail),
          switchSettling: switchedAt !== undefined && Date.now() - switchedAt < 1200,
        })
      }
      let inspection
      try {
        inspection = await executeLoginScript(tabId, { frameIds: [0] }, info)
      } catch { continue } // A navigation can destroy the document between these calls.
      documentId = inspection.documentId
      const stage = inspection.result
      if (stopped()) return stoppedResult()
      if (stage === 'accountNotFound') return result(stage)
      if (submitted.has('cancelCapacity') && !submitted.has('confirmSignOut')) {
        if (documentId !== capacityDocument || Date.now() - submitted.get('cancelCapacity') > 12000 ||
          !['waiting', 'openAccountMenu', 'openWorkspaceMenu', 'openLogoutMenu', 'showSidebar', 'confirmSignOut', 'interaction', 'challenge'].includes(stage)) return result('accountLimit')
      }
      if (help && stage === 'restartLogin') return result('signup')
      if (typing && typing.documentId !== documentId && !typing.codeEntered) return result('interrupted')
      if (reauthenticateSameAccount && openedLogin && stage && !['waiting', 'signInRedirect', 'credentialRejected'].includes(stage)
        && (stage === 'success' || stage === 'deviceLimit' || !Object.hasOwn(messages, stage))) {
        // The original homepage may show an email dialog in place. Only a
        // different committed document can confirm the resulting session.
        if (documentId === reauthEntryDocument && stage !== 'email' && stage !== 'anotherAccount' && stage !== 'selectAccount') continue
        const current = await chrome.tabs.get(tabId)
        if (stopped()) return stoppedResult()
        if (current.pendingUrl || current.status === 'loading' || current.url !== tab.url) continue
      }
      if (pendingRetry?.stage === 'restartLogin' && documentId !== pendingRetry.documentId && !tab.pendingUrl && tab.status === 'complete'
        && (tab.url === loginEntry || tab.url === 'https://chatgpt.com/')) {
        // An existing session can send the public login entry straight to ChatGPT's homepage.
        confirmRetry(pendingRetry.retry)
      }
      if (info.retry !== confirmedRetry) continue
      if (typing?.codeEntered && (documentId !== typing.documentId || stage !== 'totp' && stage !== 'waiting')) {
        // Some OTP widgets navigate as soon as the last digit arrives, without
        // a submit event. Wait for that actual transition and never retype it.
        usedSavedCredential = true
        submitted.set('totp', Date.now())
        typing = undefined
      }
      if (stage === 'signInRedirect' || (redirectTab && (!stage || stage === 'waiting'))) {
        if (typing) return result('interrupted')
        // Both documents belong to the same redirect chain. No form action
        // runs in either one, even if it has inputs or a Continue button.
        redirectDeadline ||= Date.now() + redirectTimeout
        continue
      }
      redirectDeadline = 0
      // The site may return directly to a signed-in homepage. Only the Add
      // account click belongs to the old menu. Keep the one-logout limit.
      if (info.confirmedSignOut && signOutDocument && (documentId !== signOutDocument || stage === 'returnFromSignOut')) {
        submitted.delete('addAccount')
        signOutDocument = undefined
      }
      if (stage === 'returnFromSignOut') {
        // Let ChatGPT finish its own sign-out and redirect before recovering
        // from a stalled logout page. Never repeat the logout request.
        logoutPageSince ??= Date.now()
        if (Date.now() - logoutPageSince < 5000 || tab.pendingUrl || tab.status === 'loading') continue
        const current = await chrome.tabs.get(tabId)
        if (stopped()) return stoppedResult()
        if (current.pendingUrl || current.status === 'loading' || current.url !== tab.url) continue
        if (submitted.has(stage)) return result('signOutFailed')
        submitted.set(stage, Date.now())
        await chrome.tabs.update(tabId, { url: 'https://chatgpt.com/' })
        continue
      }
      if (stage === 'switchUnconfirmed') {
        const verifySince = submitted.get('switchAccount') ?? submitted.get('settings')
        if (verifySince === undefined || Date.now() - verifySince >= 12000) return result('accountSwitchPending')
        if (Date.now() >= settingsRetry) {
          settingsRetry = Date.now() + 1800
          await chrome.tabs.reload(tabId).catch(() => {})
        }
        continue
      }
      if (stage === 'success') {
        if (checkingReauthCurrent && verifiedReauthCurrent) continue // The navigation back to the homepage is still pending.
        // The verified settings document can return to ChatGPT in the same tab.
        const finish = await executeLoginScript(tabId, { documentIds: [documentId] }, { ...info, stage: 'openChat' }).catch(() => null)
        if (stopped()) return stoppedResult()
        if (finish && finish.result !== 'success') return result(Object.hasOwn(messages, finish.result) ? finish.result : 'unknown')
        if (checkingReauthCurrent) {
          verifiedReauthCurrent = true
          continue
        }
        return finishResult('success')
      }
      if (stage === 'deviceLimit' && (tab.pendingUrl || tab.status === 'loading')) continue
      if (['signup', 'signupPassword', 'openPasswordLogin'].includes(stage) && documentId === restartDocumentId
        && (tab.pendingUrl || tab.status === 'loading' || Date.now() - submitted.get('restartLogin') < 4000)) continue
      if (stage === 'credentialRejected' || Object.hasOwn(messages, stage)) return finishResult(stage)
      if (!stage || stage === 'waiting') continue
      if (stage === 'retryPassword' || stage === 'restartLogin') {
        if (typing) return result('interrupted')
        const startedAt = Date.now()
        if (startedAt >= deadline) break
        if (tab.pendingUrl || tab.status === 'loading') continue
        if (stage === 'retryPassword') {
          if (startedAt < passwordRetryAfter) continue
          if (passwordRetries >= passwordRetryLimit) return result('passwordTimeout')
          passwordRetries++
          passwordRetryAfter = startedAt + passwordRetryDelay
        } else {
          submitted.set(stage, startedAt)
          restartDocumentId = documentId
        }
        const retry = ++retrySequence
        pendingRetry = { documentId, retry, startedAt, stage }
        const action = { ...info, stage, retry, loginEntry }
        const outcome = (await executeLoginScript(tabId, { documentIds: [documentId] }, action).catch(() => null))?.result
        if (stopped()) return stoppedResult()
        if (outcome === 'submitted') confirmRetry(retry)
        if (stage === 'restartLogin' && (outcome === 'changed' || outcome === 'waiting')) {
          submitted.delete(stage)
          restartDocumentId = undefined
          pendingRetry = undefined
        }
        if (outcome === 'credentialRejected' || Object.hasOwn(messages, outcome)) return finishResult(outcome)
        continue
      }
      if (submitted.has(stage)) {
        if (Date.now() - submitted.get(stage) > 12000) return result(stage === 'selectSignOut' ? 'accountLimit' : 'stalled')
        continue
      }
      const action = { ...info, stage }
      if (stage === 'email') action.value = email
      if (stage === 'password') {
        if (!account.password) return result('passwordRequired')
        action.value = account.password
      }
      if (stage === 'chooseAuthenticator' || stage === 'totp') {
        if (!getCurrentCode && !account.totpSecret) return finishResult('authenticator')
        if (stage === 'totp') {
          if (typing && currentCode && currentCode.expires - Date.now() < 3000) return finishResult('authenticator')
          if (!currentCode || currentCode.expires <= Date.now()) {
            try {
              currentCode = getCurrentCode ? await getCurrentCode(signal) : await authenticatorCode(account.totpSecret, Date.now())
            } catch {
              return stopped() ? stoppedResult() : finishResult('authenticator')
            }
            if (!currentCode) return finishResult('authenticator')
            // Fetching the code may outlast the current form or document.
            // Inspect again before using it, and wait for a fresh time step if needed.
            if (currentCode.expires - Date.now() >= 7000) delay = 0
            continue
          }
          if (!typing && currentCode.expires - Date.now() < 7000) continue
          Object.assign(action, currentCode)
        }
      }
      if (stopped()) return stoppedResult()
      if (Date.now() >= deadline) break
      // A navigation can consume a submit and destroy the document before Chrome
      // replies. Treat that action as attempted without resending it.
      submitted.set(stage, Date.now())
      if (stage === 'cancelCapacity') capacityDocument = documentId
      if (stage === 'confirmSignOut') signOutDocument = documentId
      if (reauthenticateSameAccount && ['expiredLogin', 'login', 'addAccount', 'email', 'selectAccount'].includes(stage)) reauthEntryDocument ??= documentId
      let outcome
      try { outcome = (await executeLoginScript(tabId, { documentIds: [documentId] }, action)).result }
      catch { continue }
      if (stopped()) return stoppedResult()
      if (Object.hasOwn(messages, outcome)) return finishResult(outcome)
      if (outcome === 'credentialRejected') return finishResult(outcome)
      if (outcome === 'submitted' || outcome === 'totpSubmitted') {
        if (stage === 'password' || stage === 'totp') usedSavedCredential = true
        // A form can disappear as soon as the digits are filled. Only an
        // actual Continue click or the form's submit receipt proves we tried it.
        if (outcome === 'totpSubmitted' && !getCurrentCode) submittedLocalTOTP = true
        typing = undefined
        if (stage === 'email' || stage === 'password') confirmedEmail = true
      } else {
        submitted.delete(stage)
        if (outcome === 'typing' || outcome === 'filled') {
          typing = { stage, documentId, codeEntered: stage === 'totp' && outcome === 'filled' }
          if (outcome === 'filled') {
            // Leave time for the page's input validation before submitting.
            delay = 180 + Math.floor(Math.random() * 61)
          } else if (stage === 'totp') {
            delay = 15 + Math.floor(Math.random() * 11)
          } else {
            textGap = true
            delay = 6 + Math.floor(Math.random() * 7)
          }
        }
      }
    }
    return result(help ? 'helpUnconfirmed' : redirectDeadline ? 'redirectStalled' : 'stalled')
  } catch {
    return stopped() ? stoppedResult() : result('unavailable')
  } finally {
    chrome.runtime.onMessage.removeListener(observe)
    if (documentId) void executeLoginScript(tabId, { documentIds: [documentId] }, { id, end: true }).catch(() => {})
  }
}

// After a manual challenge, observe only the tab from this click. Once it returns
// to ChatGPT, read the account settings in one background tab without touching
// the user's form, cookies or session response.
export async function verifyAfterChallenge(tabId, email, signal) {
  let settingsTab
  const deadline = Date.now() + 8 * 60_000
  try {
    while (!signal.aborted && Date.now() < deadline) {
      await pause(signal, 1200)
      if (signal.aborted) break
      const tab = await chrome.tabs.get(tabId)
      if (tab.pendingUrl) continue
      const address = tab.url
      if (!officialTab(address)) return
      const url = new URL(address)
      const deviceLimit = url.origin === 'https://auth.openai.com' && url.pathname === '/device-limit'
      if (!deviceLimit && (url.origin !== 'https://chatgpt.com' || url.pathname.startsWith('/auth/'))) continue
      const inspect = async id => {
        const [answer] = await chrome.scripting.executeScript({
          target: { tabId: id, frameIds: [0] }, world: 'ISOLATED',
          func: loginPage, args: [{ id: 'receipt', receiptOnly: true, email, redirectPages: [] }],
        }).catch(() => [])
        return answer?.frameId === 0 ? answer.result : undefined
      }
      if (deviceLimit) {
        const terminal = await inspect(tabId)
        if (signal.aborted || terminal === 'sessionEnded') return
        if (terminal === 'deviceLimit') return terminal
        continue
      }
      if (!settingsTab) {
        const landing = await inspect(tabId)
        if (signal.aborted || landing === 'mismatch') return
        if (landing === 'success') return 'success'
        if (landing !== 'signedIn') continue
        settingsTab = await chrome.tabs.create({ windowId: tab.windowId, url: 'https://chatgpt.com/settings/account', active: false })
      }
      const identity = await inspect(settingsTab.id)
      if (signal.aborted || identity === 'mismatch') return
      if (identity === 'success') return 'success'
    }
  } catch { /* Closed tabs and offline accounts have no conclusive result. */ }
  finally { if (settingsTab) await chrome.tabs.remove(settingsTab.id).catch(() => {}) }
}
