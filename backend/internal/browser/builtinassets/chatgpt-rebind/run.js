import { pageCall } from './pages.js'

export const steps = [
  ['account', '修改 ChatGPT 账号邮箱'],
  ['verify', '到接码地址读取验证码'],
  ['login', '登录 GPT 账号'],
  ['billing', '修改收据邮箱和账单邮箱'],
  ['sessions', '退出其他登录会话'],
  ['apps', '清空 Sign in with ChatGPT'],
]

const accountURL = 'https://chatgpt.com/settings/account'
const billingURL = 'https://chatgpt.com/settings/billing'
const securityURL = 'https://chatgpt.com/settings/security'
const chatURL = 'https://chatgpt.com/'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function exec(tabId, action, arg) {
  const run = chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: pageCall,
    args: arg === undefined ? [action] : [action, arg],
  })
  let timer
  try {
    const [result] = await Promise.race([
      run,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('script-timeout')), 8000) }),
    ])
    return result?.result
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(tabId, action, arg, timeout, ok) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      last = await exec(tabId, action, arg)
      if (ok(last)) return last
    } catch {
      /* tab still loading or isolated world not ready */
    }
    await sleep(400)
  }
  return last
}

async function openOrReuse(windowId, url, existing) {
  const prefix = String(url || '').split('?')[0]
  if (Number.isInteger(existing)) {
    try {
      await chrome.tabs.update(existing, { url, active: true })
      return existing
    } catch { /* recreate */ }
  }
  const found = (await chrome.tabs.query({ windowId })).find(tab => (tab.url || '').startsWith(prefix))
  if (found?.id) {
    if (found.url !== url) await chrome.tabs.update(found.id, { url, active: true })
    else await chrome.tabs.update(found.id, { active: true })
    return found.id
  }
  const tab = await chrome.tabs.create({ windowId, url, active: true })
  return tab.id
}

async function waitLoaded(tabId, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId)
    if (tab.status === 'complete' && tab.url && tab.url !== 'about:blank') return tab
    await sleep(250)
  }
  return chrome.tabs.get(tabId)
}

export async function runChatGPTRebind({ api, windowId, mailbox, onStatus }) {
  const say = (step, message) => onStatus?.({ step, message })
  if (!mailbox?.outlookEmail) throw new Error('实例尚未同步 Outlook 邮箱，请先从 KeyPouch 创建并打开。')

  say('account', '正在打开 ChatGPT 账号设置。')
  const chatTab = await openOrReuse(windowId, accountURL)
  say('account', '已打开账号设置标签页，正在等待页面就绪。')
  await waitLoaded(chatTab)
  await waitFor(chatTab, 'locationStartsWith', accountURL, 20000, value => value === true)
  const ready = await waitFor(chatTab, 'accountPageReady', undefined, 20000, value => value === true)
  if (ready !== true) throw new Error('账号设置页未就绪。')
  say('account', '账号设置页已就绪。')
  if (await waitFor(chatTab, 'loginRequired', undefined, 1500, value => value === true)) {
    say('login', '请先点击工具栏「登录 GPT」登录当前账号，然后再点「换绑 Outlook」。')
    throw new Error('当前实例尚未登录 ChatGPT。')
  }

  let account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 8000, value => value?.canChange || value?.current)
  if (!account?.matches) {
    if (!account?.canChange) throw new Error('账号设置页没有「Change email」按钮。')
    say('account', `正在把账号邮箱改为 ${mailbox.outlookEmail}。`)
    const beforeAuth = new Set((await authTabs()).map(tab => tab.id))
    await exec(chatTab, 'openChangeEmail')
    await waitFor(chatTab, 'verificationState', undefined, 8000, value => value === 'email')
    const submitted = await exec(chatTab, 'submitNewEmail', mailbox.outlookEmail)
    if (submitted !== 'submitted') throw new Error('未能提交新的 Outlook 邮箱。')
    say('verify', '已提交新邮箱，正在确认是否需要重新登录。')
    let needsAuth = false
    const authDeadline = Date.now() + 12000
    while (Date.now() < authDeadline) {
      const nowAuth = await authTabs()
      if (nowAuth.some(tab => !beforeAuth.has(tab.id))) { needsAuth = true; break }
      try {
        if (await exec(chatTab, 'loginRequired')) { needsAuth = true; break }
        if (await exec(chatTab, 'verificationState') === 'code') break
      } catch { /* tab navigating */ }
      await sleep(400)
    }
    if (needsAuth) {
      say('login', '改邮箱需要验证身份，正在通过「登录 GPT」登录。')
      await requestKeyPouchLoginOnAuth(mailbox.gptEmail || mailbox.outlookEmail, beforeAuth)
      const restored = await waitFor(chatTab, 'accountPageReady', undefined, 180000, value => value === true)
      if (restored !== true && !await authCleared()) {
        throw new Error('「登录 GPT」未能完成改邮箱所需的身份验证。')
      }
      await chrome.tabs.update(chatTab, { url: accountURL, active: true })
      await waitLoaded(chatTab)
    }
    say('verify', '已发送验证邮件，正在接码页读取验证码。')
    if (!mailbox.emailCodeURL) throw new Error('实例没有 Outlook 接码地址。')
    const inboxTab = await openOrReuse(windowId, mailbox.emailCodeURL)
    const code = await pollInboxCode(inboxTab)
    if (!code) throw new Error('接码页在时限内没有出现 6 位验证码。')
    say('verify', `已取得验证码 ${code}，正在提交。`)
    await chrome.tabs.update(chatTab, { url: accountURL, active: true })
    await waitLoaded(chatTab)
    await waitFor(chatTab, 'verificationState', undefined, 20000, value => value === 'code')
    const filled = await exec(chatTab, 'submitVerificationCode', code)
    if (filled !== 'submitted') throw new Error('未能提交邮箱验证码。')
    account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 30000, value => value?.matches)
    if (!account?.matches) throw new Error('提交验证码后，账号邮箱尚未变为 Outlook 邮箱。')
  }

  say('login', '账号邮箱已是 Outlook。正在检查是否需要通过「登录 GPT」重新登录。')
  await chrome.tabs.update(chatTab, { url: chatURL, active: true })
  await waitLoaded(chatTab)
  const needsLogin = await waitFor(chatTab, 'loginRequired', undefined, 8000, value => value === true)
  if (needsLogin) {
    say('login', '正在通过「登录 GPT」登录账号。')
    await requestKeyPouchLogin(chatTab, mailbox.outlookEmail)
    const loggedIn = await waitFor(chatTab, 'loggedInChatGPT', undefined, 8 * 60_000, value => value === true)
    if (loggedIn !== true) throw new Error('等待「登录 GPT」超时。请登录后再点一次「换绑 Outlook」。')
  }

  say('billing', '正在修改 Email future receipts 和账单邮箱。')
  await chrome.tabs.update(chatTab, { url: billingURL, active: true })
  await waitLoaded(chatTab)
  await waitFor(chatTab, 'settingsReady', undefined, 20000, value => value === true)
  await exec(chatTab, 'dismissUnrelatedDialogs')
  await sleep(400)
  let receipts = await waitFor(chatTab, 'receiptEmailState', mailbox.outlookEmail, 12000, value => value?.canEdit || value?.enabled)
  if (!receipts?.matches) {
    if (!receipts?.canEdit) throw new Error('账单页没有 Email future receipts 开关。')
    await exec(chatTab, 'openReceiptEditor')
    const opened = await waitFor(chatTab, 'receiptDialogReady', undefined, 8000, value => value === true)
    if (opened === true) {
      const savedReceipt = await exec(chatTab, 'submitReceiptEmail', mailbox.outlookEmail)
      if (savedReceipt !== 'submitted') throw new Error('未能保存 Email future receipts。')
      receipts = await waitFor(chatTab, 'receiptEmailState', mailbox.outlookEmail, 20000, value => value?.enabled)
      if (!receipts?.enabled) throw new Error('保存后 Email future receipts 尚未开启。')
    } else if (!receipts?.enabled) {
      throw new Error('未能打开 Email future receipts 表单。')
    }
  }

  let billing = await waitFor(chatTab, 'billingEmailState', mailbox.outlookEmail, 12000, value => typeof value?.current === 'string')
  if (!billing?.matches) {
    if (!billing?.canEdit) throw new Error('账单页没有 Edit 按钮。')
    await exec(chatTab, 'openBillingEditor')
    await waitFor(chatTab, 'billingDialogReady', undefined, 8000, value => value === true)
    const saved = await exec(chatTab, 'submitBillingEmail', mailbox.outlookEmail)
    if (saved !== 'submitted') throw new Error('未能保存账单邮箱。')
    billing = await waitFor(chatTab, 'billingEmailState', mailbox.outlookEmail, 20000, value => value?.matches)
    if (!billing?.matches) throw new Error('保存后账单邮箱尚未变为 Outlook 邮箱。')
  }

  say('sessions', '正在退出其他登录会话。')
  await chrome.tabs.update(chatTab, { url: `${securityURL}?view=sessions`, active: true })
  await waitLoaded(chatTab)
  await waitFor(chatTab, 'settingsReady', undefined, 20000, value => value === true)
  if (!/Active sessions|活动会话|活跃会话/i.test(await pageText(chatTab))) {
    await exec(chatTab, 'openActiveSessions')
    await sleep(800)
  }
  const sessionDeadline = Date.now() + 30000
  let sessionResult
  while (Date.now() < sessionDeadline) {
    await exec(chatTab, 'confirmSessionLogout')
    sessionResult = await waitFor(chatTab, 'logoutOtherSessions', undefined, 4000, value => value && typeof value.loggedOut === 'number')
    if (!sessionResult) break
    if (!sessionResult.loggedOut) break
    await sleep(800)
  }
  if (!sessionResult) throw new Error('未能打开活动会话列表。')

  say('apps', '正在核对 Sign in with ChatGPT。')
  await chrome.tabs.update(chatTab, { url: securityURL, active: true })
  await waitLoaded(chatTab)
  await waitFor(chatTab, 'settingsReady', undefined, 20000, value => value === true)
  let apps = await waitFor(chatTab, 'signInAppCount', undefined, 8000, value => value >= 0)
  if (apps > 0) {
    await exec(chatTab, 'openSignInApps')
    await sleep(800)
    await waitFor(chatTab, 'revokeSignInApps', undefined, 8000, value => value > 0)
    await exec(chatTab, 'confirmSessionLogout')
    await chrome.tabs.update(chatTab, { url: securityURL, active: true })
    await waitLoaded(chatTab)
    apps = await waitFor(chatTab, 'signInAppCount', undefined, 8000, value => value === 0)
  }
  if (apps > 0) throw new Error('Sign in with ChatGPT 仍有已授权应用。')

  say('done', `已完成。账号和账单邮箱为 ${mailbox.outlookEmail}，其他会话已退出，Sign in with ChatGPT 为 0。`)
  return true
}

async function pageText(tabId) {
  try {
    return await exec(tabId, 'pageText') || ''
  } catch {
    return ''
  }
}

async function authTabs() {
  const tabs = await chrome.tabs.query({})
  return tabs.filter(tab => /^https:\/\/auth\.openai\.com\//.test(tab.url || '') || /\/(?:auth|log-in|login)(?:\/|$)/i.test(tab.url || ''))
}

async function authLoginOpen() {
  return (await authTabs()).length > 0
}

async function authCleared() {
  return !(await authLoginOpen())
}

async function requestKeyPouchLogin(tabId, email) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: 'MAIN',
    func: address => {
      window.postMessage({ source: 'ant-chatgpt-rebind', type: 'start-login', email: address }, '*')
    },
    args: [email],
  })
}

async function requestKeyPouchLoginOnAuth(email, beforeAuth = new Set()) {
  const now = await authTabs()
  const auth = now.find(tab => !beforeAuth.has(tab.id)) || now[0]
  if (auth) {
    await chrome.tabs.update(auth.id, { active: true })
    await requestKeyPouchLogin(auth.id, email)
    return
  }
  const tabs = await chrome.tabs.query({})
  const chat = tabs.find(tab => /^https:\/\/chatgpt\.com\//.test(tab.url || ''))
  if (chat) await requestKeyPouchLogin(chat.id, email)
}

async function pollInboxCode(tabId) {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    try {
      await waitLoaded(tabId, 15000)
      const code = await exec(tabId, 'inboxCode')
      if (code) return code
    } catch { /* keep polling */ }
    await sleep(4000)
    try { await chrome.tabs.reload(tabId) } catch { return '' }
  }
  return ''
}
