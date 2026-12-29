import { pageCall } from './pages.js'
import { authenticatorCode, extractAuthenticatorSecret, generatePassword } from './totp.js'
import { mailboxLine } from './stage.js'
import { fetchLocalChatGPTEmailSetup, notifyAntEmailSetupApplied } from './sync.js'

export const steps = [
  ['login', '打开 ChatGPT 并用邮箱登录'],
  ['verify', '到 Hotmail 接码页读取验证码'],
  ['password', '添加 ChatGPT 登录密码'],
  ['totp', '开启验证器并保存种子'],
  ['sync', '保存到本机并后台同步'],
  ['sessions', '退出其他登录会话'],
  ['apps', '清空 Sign in with ChatGPT'],
]

export const hotmailURL = 'https://hotmail-auth2.vercel.app/'
const chatOrigin = 'https://chatgpt.com'
const chatURL = chatOrigin + '/'
const loginURL = 'https://chatgpt.com/auth/login'
const securityURL = 'https://chatgpt.com/settings/security'
const accountURL = 'https://chatgpt.com/settings/account'

function sleep(ms) {
  const deadline = Date.now() + ms
  return (async () => {
    while (Date.now() < deadline) {
      const slice = Math.min(1000, deadline - Date.now())
      await new Promise(resolve => setTimeout(resolve, slice))
      try { await chrome.runtime.getPlatformInfo() } catch { /* keep the worker alive */ }
    }
  })()
}

const workTabIds = new Set()
let currentWorkTabId

async function workTabs(windowId) {
  const tabs = await chrome.tabs.query({ windowId })
  // A website can open authorization in a popup from its task page.
  for (let found = true; found;) {
    found = false
    for (const tab of tabs) {
      if (workTabIds.has(tab.id) || !workTabIds.has(tab.openerTabId) || !isChatGPTTab(tab.url || tab.pendingUrl)) continue
      workTabIds.add(tab.id)
      found = true
    }
  }
  return tabs.filter(tab => workTabIds.has(tab.id))
}

async function withTabEditRetry(run) {
  let last
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await run()
    } catch (error) {
      last = error
      if (!/cannot be edited right now|user may be dragging/i.test(String(error?.message || error))) throw error
      await sleep(300)
    }
  }
  throw last
}

function updateTab(tabId, update) {
  return withTabEditRetry(() => chrome.tabs.update(tabId, update))
}

function keepLoaded(tabId) {
  return updateTab(tabId, { autoDiscardable: false }).catch(() => {})
}

async function waitVerificationOutcome(tabId, timeout = 12000) {
  const deadline = Date.now() + timeout
  let last = ''
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    const url = tab?.url || ''
    if (!/email-verification/i.test(url)) return { state: 'left', url }
    last = await exec(tabId, 'verificationState').catch(() => '')
    if (last === 'rejected' || last === 'oops' || last === 'need-resend') return { state: last, url }
    await sleep(400)
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  return { state: last || 'code', url: tab?.url || '' }
}

async function createBackgroundTab(windowId, url) {
  const tab = await withTabEditRetry(() => chrome.tabs.create({ windowId, url, active: false }))
  workTabIds.add(tab.id)
  await keepLoaded(tab.id)
  return tab.id
}

function scriptWorld(action) {
  if (/^(wakePage|submitVerificationCode|submitTOTP|submitNewPassword|submitPendingLoginPassword|clickContinue|fillEmail)$/.test(action)) return 'MAIN'
  return 'ISOLATED'
}

async function exec(tabId, action, arg) {
  const args = action.startsWith('hotmail') ? [action, arg ?? null, hotmailURL]
    : arg === undefined ? [action] : [action, arg]
  const run = chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: scriptWorld(action), func: pageCall,
    args,
  })
  let timer
  try {
    const [result] = await Promise.race([
      run,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('script-timeout')), 15000) }),
    ])
    return result?.result
  } finally {
    clearTimeout(timer)
  }
}

async function execMain(tabId, func, arg) {
  const run = chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: 'MAIN', func,
    args: arg === undefined ? [] : [arg],
  })
  let timer
  try {
    const [result] = await Promise.race([
      run,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('script-timeout')), 15000) }),
    ])
    return result?.result
  } finally {
    clearTimeout(timer)
  }
}

function installSignInAppCapture() {
  if (window.__antSignInApps?.orig) return 'ready'
  const orig = window.fetch.bind(window)
  const box = { orig, headers: null }
  window.__antSignInApps = box
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input && input.url || ''
      if (String(url).includes('/backend-api/client_applications')) {
        const h = init && init.headers
        const read = name => {
          if (!h) return ''
          if (typeof Headers !== 'undefined' && h instanceof Headers) return h.get(name) || ''
          if (typeof h.get === 'function') return h.get(name) || ''
          const key = Object.keys(h).find(k => k.toLowerCase() === name.toLowerCase())
          return key ? String(h[key]) : ''
        }
        const authorization = read('Authorization')
        if (authorization) {
          box.headers = {
            Authorization: authorization,
            'ChatGPT-Account-Id': read('ChatGPT-Account-Id'),
            'OAI-Device-Id': read('OAI-Device-Id'),
            'OAI-Client-Session': read('OAI-Client-Session'),
            originator: read('originator') || 'web',
            'x-openai-web-frontend': read('x-openai-web-frontend') || 'web',
          }
        }
      }
    } catch { /* ignore */ }
    return orig(input, init)
  }
  return 'ready'
}

function capturedSignInAppAuth() {
  return window.__antSignInApps?.headers ? 'ready' : ''
}

async function revokeCapturedSignInApps() {
  const box = window.__antSignInApps
  if (!box?.headers || !box.orig) return { remaining: -1, revoked: 0 }
  const orig = box.orig
  const headers = box.headers
  const list = await orig('/backend-api/client_applications', { credentials: 'include', headers }).then(r => r.json())
  const items = [...(list.third_party_items || []), ...(list.items || [])]
  let revoked = 0
  for (const item of items) {
    if (!item?.id || !item.disconnect_target) continue
    const res = await orig('/backend-api/client_applications/' + encodeURIComponent(item.id) + '/permissions/revoke', {
      method: 'POST',
      credentials: 'include',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: item.disconnect_target }),
    })
    if (res.ok || res.status === 404) revoked += 1
  }
  const after = await orig('/backend-api/client_applications', { credentials: 'include', headers }).then(r => r.json())
  const remaining = [...(after.third_party_items || []), ...(after.items || [])].length
  window.fetch = orig
  window.__antSignInApps = null
  return { remaining, revoked }
}

async function waitFor(tabId, action, arg, timeout, ok) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      last = await exec(tabId, action, arg)
      if (ok(last)) return last
    } catch { /* still loading */ }
    await sleep(400)
  }
  return last
}

async function waitLoaded(tabId, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (tab.status === 'complete') return tab
    } catch { /* keep waiting */ }
    await sleep(250)
  }
  return chrome.tabs.get(tabId)
}

async function openOrReuse(windowId, url) {
  const tabs = await workTabs(windowId)
  const existing = tabs.find(tab => (tab.url || '').startsWith(url.split('?')[0]))
  if (existing?.id) {
    if (existing.url !== url) await updateTab(existing.id, { url })
    return existing.id
  }
  return createBackgroundTab(windowId, url)
}

export function isChatGPTTab(url) {
  try {
    const href = new URL(url)
    return !href.username && !href.password && (href.origin === 'https://chatgpt.com' || href.origin === 'https://auth.openai.com')
  } catch {
    return false
  }
}

async function loginFromPasswordTab(windowId, tabId, email, say, pendingPassword) {
  await keepLoaded(tabId)
  if (pendingPassword && await exec(tabId, 'submitPendingLoginPassword', { email, password: pendingPassword.password }) === 'submitted') {
    say('login', '正在核对官网是否接受暂存密码。')
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (!tab || !isChatGPTTab(tab.url)) break
      const state = await exec(tabId, 'loginState').catch(() => '')
      if (['manual', 'totp', 'email-code'].includes(state)) break
      if (tab.status === 'complete' && !tab.pendingUrl && new URL(tab.url).origin === chatOrigin &&
          await exec(tabId, 'loggedInChatGPT').catch(() => false)) {
        return { passwordVerifiedTabId: tabId }
      }
      if (await exec(tabId, 'pendingLoginOutcome').catch(() => '') === 'rejected') {
        throw Object.assign(new Error('官网未接受暂存密码。暂存记录已保留，请在官网核对登录方式。'), { tabId })
      }
      await sleep(400)
    }
    throw Object.assign(new Error('官网尚未确认暂存密码可用。请打开待处理页面核对，暂存记录已保留。'), { tabId })
  }
  say('login', '账号已有密码，改用一次性验证码登录，不修改密码。')
  if (!await exec(tabId, 'clickOneTimeCode')) throw new Error('未找到一次性验证码登录入口。')
  const codeLogin = await waitForLoginNext(windowId, tabId, 25000, ['email-code'])
  if (codeLogin.state === 'email-code') return 'code'
  throw new Error('点击一次性验证码后未出现邮箱验证页。')
}

async function loginWithEmail(tabId, email, say, pendingPassword) {
  await waitLoaded(tabId)
  if (await exec(tabId, 'loggedInChatGPT').catch(() => false)) return 'logged-in'
  const sidebarOpened = await exec(tabId, 'openLoginSidebar').catch(() => false)
  if (sidebarOpened && await waitFor(tabId, 'loggedInChatGPT', undefined, 5000, value => value === true)) {
    return 'logged-in'
  }
  say('login', '正在打开 ChatGPT 登录页。')
  const href = (await chrome.tabs.get(tabId)).url || ''
  if (!/\/auth\/login/i.test(href) && !/auth\.openai\.com/.test(href)) {
    await updateTab(tabId, { url: loginURL })
    await waitLoaded(tabId)
    if (await exec(tabId, 'loggedInChatGPT').catch(() => false)) return 'logged-in'
  }
  await keepLoaded(tabId)
  await waitFor(tabId, 'clickLogin', undefined, 5000, value => value === true)
  await exec(tabId, 'clickContinueWithEmail').catch(() => false)
  let windowId = (await chrome.tabs.get(tabId)).windowId
  let opened = await waitForLoginNext(windowId, tabId, 20000, ['chooser', 'email', 'email-code', 'password'])
  if (opened.state === 'chooser') {
    await keepLoaded(opened.tabId)
    if (!await exec(opened.tabId, 'clickContinueWithEmail')) throw new Error('未找到用邮箱继续登录。')
    opened = await waitForLoginNext(windowId, opened.tabId, 20000, ['email', 'email-code', 'password'])
  }
  if (opened.state === 'email-code') return 'code'
  if (opened.state === 'password') {
    return loginFromPasswordTab(windowId, opened.tabId, email, say, pendingPassword)
  }
  if (opened.state !== 'email') throw new Error('未找到 ChatGPT 邮箱登录框。')
  tabId = opened.tabId
  await keepLoaded(tabId)
  say('login', `正在输入邮箱 ${email}。`)
  const filled = await exec(tabId, 'fillEmail', email)
  if (filled !== 'filled') throw new Error('未能填入登录邮箱。')
  const continued = await exec(tabId, 'clickContinue')
  if (continued !== 'clicked') throw new Error('未能点击继续登录。')
  windowId = (await chrome.tabs.get(tabId)).windowId
  const next = await waitForLoginNext(windowId, tabId, 25000)
  if (next.state === 'email-code') return 'code'
  if (next.state === 'password') {
    return loginFromPasswordTab(windowId, next.tabId, email, say, pendingPassword)
  }
  if (await exec(tabId, 'loggedInChatGPT').catch(() => false)) return 'logged-in'
  throw new Error('提交邮箱后未出现验证码页。')
}

async function waitForLoginNext(windowId, tabId, timeout, want = ['email-code', 'password', 'totp', 'chooser']) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const tabs = await workTabs(windowId)
    const ordered = [
      ...tabs.filter(tab => /email-verification/i.test(tab.url || '')),
      ...tabs.filter(tab => /log-in\/password|auth\.openai\.com/i.test(tab.url || '')),
      ...tabs.filter(tab => tab.id === tabId),
      ...tabs.filter(tab => isChatGPTTab(tab.url || '')),
    ]
    const seen = new Set()
    for (const tab of ordered) {
      if (!tab?.id || seen.has(tab.id)) continue
      seen.add(tab.id)
      if (await exec(tab.id, 'sessionEnded').catch(() => false)) continue
      const state = await exec(tab.id, 'loginState').catch(() => '')
      if (state === 'manual' || /just a moment/i.test(tab.title || '')) {
        throw Object.assign(new Error('ChatGPT 需要人工验证。请点击「打开待处理页面」并完成验证后重试。'), { tabId: tab.id })
      }
      if (want.includes(state)) {
        currentWorkTabId = tab.id
        return { tabId: tab.id, state }
      }
    }
    await sleep(400)
  }
  const state = await exec(tabId, 'loginState').catch(() => '')
  return { tabId, state }
}

async function prepareHotmailReader(windowId, record, say, refresh) {
  const line = mailboxLine(record.rawInfo, record.email)
  if (!line) throw new Error('原始信息缺少可用的邮箱|密码|令牌|客户端 ID。')
  say('verify', refresh ? '验证码报错，正在刷新接码页。' : '正在打开 Hotmail 接码页。')
  const tabId = await openOrReuse(windowId, hotmailURL)
  if (refresh && !(await chrome.tabs.get(tabId)).active) await chrome.tabs.reload(tabId)
  await waitLoaded(tabId, 25000)
  if (await waitFor(tabId, 'hotmailReady', undefined, 20000, value => value === true) !== true) {
    throw new Error('接码页尚未加载完成。')
  }
  const filled = await waitFor(tabId, 'hotmailFill', line, 20000, value => value === 'filled')
  if (filled !== 'filled') throw new Error('未能把原始信息填入接码页。')
  await exec(tabId, 'hotmailRead')
  return tabId
}

async function readHotmailCode(windowId, record, say, used = new Set(), refresh = false) {
  const tabId = await prepareHotmailReader(windowId, record, say, refresh)
  say('verify', refresh ? '已刷新接码页，正在读取新的验证码。' : '已点击 Read Mail，正在等待验证码。')
  await sleep(4000)
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    const code = await exec(tabId, 'hotmailCode').catch(() => '')
    if (code && !used.has(code)) return { tabId, code }
    await sleep(4000)
    await exec(tabId, 'hotmailRead').catch(() => {})
  }
  throw new Error('接码页在时限内没有出现新的 6 位验证码。')
}

async function verificationTab(windowId, preferredId) {
  const tabs = await workTabs(windowId)
  const match = tabs.find(tab => /email-verification/i.test(tab.url || ''))
    || tabs.find(tab => /\/reset-password\/|\/new-password/i.test(tab.url || ''))
    || tabs.find(tab => /auth\.openai\.com/.test(tab.url || ''))
  if (match?.id) return match.id
  return preferredId
}

export async function submitEmailCode(tabId, code, say) {
  const id = await verificationTab((await chrome.tabs.get(tabId)).windowId, tabId)
  currentWorkTabId = id
  say('verify', '已取得验证码，正在后台提交。')
  await keepLoaded(id)
  await waitLoaded(id)
  await exec(id, 'wakePage').catch(() => {})
  let ready = await waitFor(id, 'verificationState', undefined, 20000, value => value === 'code' || value === 'rejected' || value === 'need-resend' || value === 'oops')
  if (ready === 'oops') {
    await exec(id, 'clickTryAgain').catch(() => {})
    await waitLoaded(id)
    await exec(id, 'wakePage').catch(() => {})
    ready = await waitFor(id, 'verificationState', undefined, 12000, value => value === 'code' || value === 'rejected' || value === 'need-resend')
  }
  if (ready === 'need-resend') {
    await exec(id, 'clickResendEmail')
    say('verify', '验证码未能发出，已点击重新发送。')
    throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
  }
  if (ready === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
  let filled = await exec(id, 'submitVerificationCode', code)
  if (filled === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
  if (filled !== 'submitted' && filled !== 'not-filled') throw new Error('未能提交邮箱验证码。')
  if (filled === 'not-filled') throw new Error('验证码未能填入验证框。')
  let result = await waitVerificationOutcome(id, 12000)
  if (result.state === 'code') {
    say('verify', '验证页仍停留在输入框，正在再次提交。')
    await exec(id, 'wakePage').catch(() => {})
    filled = await exec(id, 'submitVerificationCode', code)
    if (filled === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
    result = await waitVerificationOutcome(id, 12000)
  }
  if (result.state === 'oops') {
    say('verify', 'OpenAI 页面报错，正在重试当前验证码。')
    await exec(id, 'clickTryAgain').catch(() => {})
    await waitLoaded(id)
    await exec(id, 'wakePage').catch(() => {})
    const againReady = await waitFor(id, 'verificationState', undefined, 12000, value => value === 'code' || value === 'rejected')
    if (againReady === 'code') {
      const again = await exec(id, 'submitVerificationCode', code)
      if (again === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
      result = await waitVerificationOutcome(id, 12000)
    } else {
      result = { state: againReady }
    }
  }
  if (result.state === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
  if (result.state === 'code' || result.state === 'need-resend') {
    throw new Error('邮箱验证仍未完成，将重试当前或最新验证码。')
  }
  return id
}

async function resolveTotpSecret(record) {
  const fromRecord = typeof record?.totpSecret === 'string' ? record.totpSecret.trim() : ''
  if (fromRecord) return fromRecord
  const fresh = await fetchLocalChatGPTEmailSetup(record?.email || '')
  const fromLocal = typeof fresh?.totpSecret === 'string' ? fresh.totpSecret.trim() : ''
  if (fromLocal && record) record.totpSecret = fromLocal
  return fromLocal
}

async function submitLoginTotp(tabId, record, say) {
  const secret = await resolveTotpSecret(record)
  if (!secret) throw Object.assign(new Error('需要手动填写验证器验证码。请点击「打开待处理页面」。'), { tabId })
  say('login', '邮箱已通过，正在填写身份验证器动态码。')
  const otp = await authenticatorCode(secret)
  if (!otp?.value) throw new Error('本机 2FA 种子无法生成动态码。')
  const filled = await exec(tabId, 'submitTOTP', otp.value)
  if (filled !== 'submitted') throw new Error('未能提交身份验证器动态码。')
}

async function waitLoggedIn(windowId, tabId, record, say) {
  const deadline = Date.now() + 45000
  let totpTried = false
  while (Date.now() < deadline) {
    const tabs = await workTabs(windowId)
    const passwordForm = tabs.find(tab => /\/reset-password\/|\/new-password/i.test(tab.url || ''))
    if (passwordForm?.id) return passwordForm.id
    for (const tab of tabs.filter(item => /email-verification/i.test(item.url || ''))) {
      const state = await exec(tab.id, 'verificationState').catch(() => '')
      if (state === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
      if (state === 'oops') await exec(tab.id, 'clickTryAgain').catch(() => {})
    }
    if (!totpTried) {
      const challenge = tabs.find(tab => /mfa-challenge/i.test(tab.url || ''))
        || tabs.find(tab => /auth\.openai\.com/.test(tab.url || ''))
      if (challenge?.id) {
        const state = await exec(challenge.id, 'loginState').catch(() => '')
        if (state === 'manual') {
          throw Object.assign(new Error('ChatGPT 需要人工验证。请点击「打开待处理页面」并完成验证后重试。'), { tabId: challenge.id })
        }
        if (state === 'totp') {
          totpTried = true
          await submitLoginTotp(challenge.id, record, say)
          await sleep(800)
          continue
        }
      }
    }
    const stillAuth = tabs.some(tab => /email-verification/i.test(tab.url || ''))
    if (!stillAuth) {
      for (const tab of tabs.filter(item => isChatGPTTab(item.url || ''))) {
        const loggedIn = await exec(tab.id, 'loggedInChatGPT').catch(() => false)
        if (loggedIn) return tab.id
      }
      const home = tabs.find(tab => /^https:\/\/chatgpt\.com\/?(\?|#|$)/.test(tab.url || ''))
      if (home?.id) return home.id
    }
    await sleep(800)
  }
  const leftover = await workTabs(windowId)
  if (leftover.some(tab => /email-verification/i.test(tab.url || ''))) {
    throw new Error('邮箱验证仍未完成，将重试当前或最新验证码。')
  }
  throw new Error('提交验证码后尚未确认 ChatGPT 已登录。')
}

async function completeEmailCode(windowId, tabId, record, say, used = new Set()) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt === 0) {
      say('verify', '正在等待新的验证码邮件到达后再去接码。')
      await sleep(15000)
    } else {
      say('verify', attempt === 1 ? '验证尚未完成，正在用当前验证码重试。' : '验证码报错，5 秒后再刷新接码页读取新码。')
      await sleep(attempt === 1 ? 2000 : 5000)
      const verifyId = await verificationTab(windowId, tabId)
      await exec(verifyId, 'clickTryAgain').catch(() => {})
      if (attempt >= 2) {
        await exec(verifyId, 'clickResendEmail').catch(() => {})
        say('verify', '正在刷新接码页读取新的验证码。')
      }
    }
    const { code } = await readHotmailCode(windowId, record, say, used, attempt >= 2)
    try {
      const submittedId = await submitEmailCode(tabId, code, say)
      const done = await waitLoggedIn(windowId, submittedId, record, say)
      used.add(code)
      return done
    } catch (error) {
      if (/未被 OpenAI 接受/.test(error.message)) used.add(code)
      if (!/未被 OpenAI 接受|仍未完成/.test(error.message) || attempt === 4) throw error
    }
  }
  throw new Error('未能用邮箱验证码完成登录。')
}

async function hasEmailVerification(windowId, tabId) {
  const href = (await chrome.tabs.get(tabId).catch(() => ({}))).url || ''
  if (/email-verification/i.test(href)) return true
  return (await workTabs(windowId)).some(tab => /email-verification/i.test(tab.url || ''))
}

async function livePasswordLoginTab(windowId, tabId) {
  const tabs = await workTabs(windowId)
  const candidates = []
  const href = (await chrome.tabs.get(tabId).catch(() => ({}))).url || ''
  if (/log-in\/password/i.test(href)) candidates.push({ id: tabId })
  for (const tab of tabs) {
    if (tab?.id && /log-in\/password/i.test(tab.url || '')) candidates.push(tab)
  }
  const seen = new Set()
  for (const tab of candidates) {
    if (!tab?.id || seen.has(tab.id)) continue
    seen.add(tab.id)
    if (await exec(tab.id, 'sessionEnded').catch(() => false)) continue
    const state = await exec(tab.id, 'loginState').catch(() => '')
    if (state === 'password' || state === 'email-code' || state === 'email' || state === 'chooser') return tab.id
  }
  return 0
}

async function loginChallengeTab(windowId, tabId) {
  const passwordTabId = await livePasswordLoginTab(windowId, tabId)
  if (passwordTabId) return passwordTabId
  const tabs = await workTabs(windowId)
  const sso = tabs.find(tab => /auth\.openai\.com\/sso/i.test(tab.url || '') && !/just a moment/i.test(tab.title || ''))
    || tabs.find(tab => /how do you want to log in/i.test(tab.title || ''))
  if (sso?.id && !(await exec(sso.id, 'sessionEnded').catch(() => false))) return sso.id
  if (await exec(tabId, 'loginState').catch(() => '') === 'chooser') return tabId
  return 0
}

async function completeReauth(windowId, tabId, record, say) {
  if (await hasEmailVerification(windowId, tabId)) {
    say('verify', '需要再次邮箱验证。')
    return completeEmailCode(windowId, tabId, record, say)
  }
  const challengeId = await loginChallengeTab(windowId, tabId)
  if (challengeId) {
    await keepLoaded(challengeId)
    const state = await exec(challengeId, 'loginState').catch(() => '')
    if (state === 'email-code') return completeEmailCode(windowId, challengeId, record, say)
    if (state === 'chooser' || state === 'email' || state === 'login') {
      say('login', '安全操作需要再次登录，改用一次性验证码，不修改密码。')
      const login = await loginWithEmail(challengeId, record.email, say)
      if (login === 'code') return completeEmailCode(windowId, challengeId, record, say)
      return challengeId
    }
    say('login', '安全操作需要再次登录，改用一次性验证码，不修改密码。')
    const oneTime = await exec(challengeId, 'clickOneTimeCode')
    if (!oneTime) throw new Error('未找到一次性验证码登录入口。')
    await waitFor(challengeId, 'loginState', undefined, 25000, value => value === 'email-code')
    return completeEmailCode(windowId, challengeId, record, say)
  }
  if (await exec(tabId, 'sessionExpired').catch(() => false)) {
    say('login', '会话已过期，正在重新登录。')
    await keepLoaded(tabId)
    await exec(tabId, 'clickLogin').catch(() => {})
    const login = await loginWithEmail(tabId, record.email, say)
    if (login === 'code') return completeEmailCode(windowId, tabId, record, say)
    return tabId
  }
  return tabId
}

async function passwordFormTabId(windowId) {
  const tabs = await workTabs(windowId)
  return (tabs.find(tab => /\/reset-password\/|\/new-password/i.test(tab.url || '')) || {}).id || 0
}

async function ensureSecurityPage(tabId, record, say, ready, inspectPassword = false) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await updateTab(tabId, { url: securityURL })
    await waitLoaded(tabId)
    let inspectedPasswordMenu = false
    const deadline = Date.now() + 25000
    while (Date.now() < deadline) {
      const windowId = (await chrome.tabs.get(tabId)).windowId
      const state = await exec(tabId, 'securityState').catch(() => null)
      if (state && ready(state)) return { tabId, state }
      if (inspectPassword && state?.passwordMenu && !inspectedPasswordMenu) {
        inspectedPasswordMenu = await exec(tabId, 'openPasswordMenu').catch(() => false)
      }
      if (!(await exec(tabId, 'loggedInChatGPT').catch(() => false)) && (await hasEmailVerification(windowId, tabId) || await exec(tabId, 'sessionExpired').catch(() => false) || await loginChallengeTab(windowId, tabId))) {
        tabId = await completeReauth(windowId, tabId, record, say)
        break
      }
      await sleep(400)
    }
  }
  throw new Error('未能打开 ChatGPT 安全设置。')
}

function requireConfirmedSave(reply, field) {
  const backup = field === '2FA' ? '种子已暂存在本实例。' : '新密码已暂存在本实例。'
  const stopped = '已停止，未退出其他会话或撤销应用授权。' + backup + '请保留当前登录。'
  if (reply?.bindingRequired === true) throw new Error('请从 Ant 账号列表打开对应实例。' + stopped)
  if (reply?.ok !== true || reply.localSaved !== true || reply.localCommitted !== true ||
      reply.error || typeof reply.pending !== 'boolean') {
    const saved = reply?.localSaved === true ? '账号列表已保存，实例凭据尚未确认。' : ''
    throw new Error(`Ant 未确认${field}已完整保存。${saved}${stopped}`)
  }
}

async function checkLocalWrite(record, expected = {}) {
  const result = await notifyAntEmailSetupApplied({
    email: record.email, site: record.site, recordId: record.recordId,
    recordUid: record.recordUid, ...expected, checkOnly: true,
  })
  if (result?.ok !== true || result.localReady !== true || !result.recordUid ||
      record.recordUid && result.recordUid !== record.recordUid ||
      !Number.isSafeInteger(result.version) || result.version <= 0) {
    throw new Error('本机账号或凭据无法核对。请从 Ant 账号列表打开对应实例，检查同步中心，并保留当前登录。')
  }
  record.recordUid = result.recordUid
  return result.version
}

async function localHasPassword(record) {
  if (record?.hasPassword) return true
  const fresh = await fetchLocalChatGPTEmailSetup(record?.email || '')
  if (fresh?.hasPassword) {
    if (record) record.hasPassword = true
    return true
  }
  return false
}

async function passwordChangeBlocked(windowId, tabId) {
  const tabs = await workTabs(windowId).catch(() => [])
  for (const tab of [{ id: tabId }, ...tabs]) {
    if (!tab?.id) continue
    const info = await chrome.tabs.get(tab.id).catch(() => ({}))
    const href = info.url || ''
    const title = info.title || ''
    if (/auth\.openai\.com\/error/i.test(href) || /can.?t change your password yet|wait 24 hours/i.test(title)) return true
    const text = await pageText(tab.id).catch(() => '')
    if (/can.?t change your password yet|wait 24 hours|for your security/i.test(text)) return true
  }
  return false
}

function passwordBackupKey(record) {
  return 'antChatGPTEmailSetupPendingPassword:' + record.recordUid
}

async function checkPasswordBackup(record) {
  const key = passwordBackupKey(record)
  const { [key]: pending } = await chrome.storage.local.get(key)
  if (!pending) return
  if (typeof pending.password === 'string' && pending.password) {
    const expected = { password: pending.password }
    if (!await checkLocalWrite(record, expected).catch(() => false)) {
      if (!Number.isSafeInteger(pending.version) || pending.version <= 0) {
        throw new Error('上次的密码暂存记录需要核对。请保留当前登录。')
      }
      if (pending.confirmed === false) return pending
      if (pending.confirmed !== true) throw new Error('上次的密码暂存记录需要核对。请保留当前登录。')
      const reply = await notifyAntEmailSetupApplied({
        email: record.email, site: record.site, recordId: record.recordId, recordUid: record.recordUid,
        version: pending.version, ...expected,
      })
      requireConfirmedSave(reply, '密码')
      await checkLocalWrite(record, expected)
    }
    record.hasPassword = true
    await chrome.storage.local.remove(key)
    return
  }
  throw new Error('上次的密码暂存记录需要核对。请保留当前登录。')
}

async function recoverVerifiedPassword(record, pending) {
  const key = passwordBackupKey(record)
  await chrome.storage.local.set({ [key]: { ...pending, confirmed: true } })
  await checkPasswordBackup(record)
}

async function addPassword(tabId, password, record, say, pendingPassword) {
  say('password', '正在打开安全设置并添加密码。')
  let opened = await ensureSecurityPage(tabId, record, say, state =>
    state.canAddPassword || state.canChangePassword || state.hasPassword || state.newPasswordForm, true)
  tabId = opened.tabId
  if (pendingPassword) {
    if (!opened.state.canAddPassword || opened.state.canChangePassword || opened.state.hasPassword || opened.state.newPasswordForm) {
      throw Object.assign(new Error('官网已有密码或无法确认可以添加密码。暂存密码仍保留，请打开安全设置核对。'), { tabId })
    }
    password = pendingPassword.password
    say('password', '官网仍显示可以添加密码，正在用上次暂存的密码重试。')
  }
  const known = await localHasPassword(record)
  if (opened.state.hasPassword && !opened.state.canAddPassword && known) {
    say('password', '账号已有密码，本机记录也有，不修改。')
    return { tabId, passwordSaved: false }
  }
  if (opened.state.hasPassword && !known) {
    say('password', '账号已有密码，本机记录没有，正在改为新密码并保存。')
  }
  let current = tabId
  let passwordTab = current
  if (opened.state.newPasswordForm) {
    passwordTab = opened.tabId
  } else {
    if (!(opened.state.canAddPassword || opened.state.canChangePassword)) throw new Error('安全设置中没有添加或修改密码的入口。')
    const action = opened.state.canAddPassword ? 'add' : 'change'
    if (!await exec(tabId, 'clickAddPassword', action)) throw new Error('未能打开 ChatGPT 密码设置。')
    const followDeadline = Date.now() + 25000
    while (Date.now() < followDeadline) {
      const windowId = (await chrome.tabs.get(current)).windowId
      if (await passwordChangeBlocked(windowId, current)) {
        throw new Error('OpenAI 限制 24 小时内再次修改密码。本机记录仍没有这份密码，请到期后再运行 GPT 邮箱登录。')
      }
      if (await hasEmailVerification(windowId, current)) {
        say('password', '添加密码需要再次邮箱验证。')
        current = await completeEmailCode(windowId, current, record, say)
        const formId = await passwordFormTabId((await chrome.tabs.get(current)).windowId)
        if (formId) {
          passwordTab = formId
          break
        }
        await sleep(2000)
        continue
      }
      const tabs = await workTabs(windowId)
      const form = tabs.find(tab => /\/reset-password\/|\/new-password/i.test(tab.url || ''))
      if (form?.id) {
        passwordTab = form.id
        break
      }
      const state = await exec(current, 'securityState').catch(() => null)
      if (state?.newPasswordForm) {
        passwordTab = current
        break
      }
      await sleep(500)
    }
  }
  await keepLoaded(passwordTab)
  await waitLoaded(passwordTab)
  const formReady = await waitFor(passwordTab, 'securityState', undefined, 20000, value => value?.newPasswordForm || value?.hasPassword)
  if (!formReady?.newPasswordForm) {
    throw new Error('未确认密码已提交，已停止。请保留当前登录并核对账号安全设置。')
  }
  if (await exec(passwordTab, 'authError')) {
    throw Object.assign(new Error('OpenAI 密码设置页已报错，请打开待处理页面核对。'), { tabId: passwordTab })
  }
  if (await exec(passwordTab, 'passwordChangeConfirmed')) {
    throw new Error('官网页面已有旧的密码确认结果。请保留当前登录并核对账号安全设置。')
  }
  const version = await checkLocalWrite(record)
  const key = passwordBackupKey(record)
  await chrome.storage.local.set({ [key]: { password, version, confirmed: false } })
  let officialError = false
  try {
    const submitted = await exec(passwordTab, 'submitNewPassword', password)
    if (submitted !== 'submitted') throw new Error('未能提交 ChatGPT 登录密码。')
    const confirmed = await waitFor(passwordTab, 'passwordChangeConfirmed', undefined, 8000, value => value === true)
    if (!confirmed) {
      officialError = await exec(passwordTab, 'authError').catch(() => false)
      if (officialError) throw new Error('password setup error page')
      // The password row proves success only when we observed the Add option first.
      if (!opened.state.canAddPassword) throw new Error('官网未确认新密码。')
      opened = await ensureSecurityPage(tabId, record, say, state => state.hasPassword && !state.newPasswordForm, true)
    }
    await chrome.storage.local.set({ [key]: { password, version, confirmed: true } })
  } catch {
    const message = officialError ? 'OpenAI 在提交后返回了错误页。' : '官网未确认新密码。'
    throw Object.assign(new Error(message + '密码已暂存在本实例，请保留当前登录。'), { tabId: passwordTab })
  }
  say('password', '正在把已确认的密码保存到 Ant。')
  const passwordApplied = await notifyAntEmailSetupApplied({
    email: record.email, site: record.site, recordId: record.recordId, recordUid: record.recordUid, version, password,
  })
  requireConfirmedSave(passwordApplied, '密码')
  await checkLocalWrite(record, { password })
  await chrome.storage.local.remove(key).catch(() => {})
  record.hasPassword = true
  say('password', passwordApplied.pending ? '密码已保存到 Ant，仍待同步。' : '密码已保存到 Ant。')
  return { tabId: opened.tabId, passwordSaved: true, password }
}

async function totpSetupTab(windowId, tabId) {
  const tabs = await workTabs(windowId)
  const setup = tabs.find(tab => /[?&](?:action=enable|factor=totp)/i.test(tab.url || ''))
  if (setup?.id) return setup.id
  for (const tab of tabs) {
    if (!tab?.id) continue
    const text = await pageText(tab.id)
    if (/set up an authenticator app|you.ll need an authenticator app/i.test(text)) return tab.id
  }
  return tabId
}

async function revealAuthenticatorSecret(tabId) {
  let secret = extractAuthenticatorSecret(await exec(tabId, 'read2FASecret').catch(() => ''))
  if (secret) return secret
  await exec(tabId, 'clickSetupKey').catch(() => {})
  await exec(tabId, 'reveal2FASecret').catch(() => {})
  secret = extractAuthenticatorSecret(await exec(tabId, 'read2FASecret').catch(() => ''))
  if (secret) return secret
  await exec(tabId, 'clickDialogContinue').catch(() => {})
  await sleep(600)
  await exec(tabId, 'clickSetupKey').catch(() => {})
  await exec(tabId, 'reveal2FASecret').catch(() => {})
  secret = extractAuthenticatorSecret(await exec(tabId, 'read2FASecret').catch(() => ''))
  return secret || ''
}

function authenticatorBackupKey(record) {
  return 'antChatGPTEmailSetupPendingAuthenticator:' + record.recordUid
}

async function checkAuthenticatorBackup(record) {
  const key = authenticatorBackupKey(record)
  const { [key]: pending } = await chrome.storage.local.get(key)
  if (!pending) return
  if (typeof pending.secret === 'string' && pending.secret) {
    const saved = await checkLocalWrite(record, { totpSecret: pending.secret }).catch(() => false)
    if (saved) {
      await chrome.storage.local.remove(key).catch(() => {})
      return
    }
  }
  throw new Error(pending.confirmed
    ? '上次的 2FA 种子仍暂存在当前实例，尚未确认写入 Ant。请保留当前登录，先核对并补存种子。'
    : '上次的 2FA 种子仍暂存在当前实例，官网启用状态有待核对。请保留当前登录。')
}

async function addAuthenticator(tabId, record, say) {
  say('totp', '正在开启验证器。')
  for (let round = 0; round < 3; round++) {
    const opened = await ensureSecurityPage(tabId, record, say, state => state.canEnable2FA || state.has2FA)
    tabId = opened.tabId
    if (opened.state.has2FA) {
      if (!await resolveTotpSecret(record)) {
        throw new Error('官网已启用 2FA，但 Ant 没有此账号的种子。请保留当前登录并核对已有验证器。')
      }
      say('totp', '账号已开启 2FA，不修改。')
      return null
    }
    await keepLoaded(tabId)
    await exec(tabId, 'clickMFASwitch')
    const deadline = Date.now() + 25000
    while (Date.now() < deadline) {
      const windowId = (await chrome.tabs.get(tabId)).windowId
      const setupId = await totpSetupTab(windowId, tabId)
      const setupLogin = await exec(setupId, 'loginState').catch(() => '')
      const setupExpired = await exec(setupId, 'sessionExpired').catch(() => false)
      if (await hasEmailVerification(windowId, setupId) || setupExpired || (['password', 'chooser', 'email', 'email-code'].includes(setupLogin) && !/\/settings\/security/i.test((await chrome.tabs.get(setupId).catch(() => ({}))).url || ''))) {
        say('totp', '开启 2FA 需要再次登录。')
        tabId = await completeReauth(windowId, setupId, record, say)
        break
      }
      await keepLoaded(setupId)
      const secret = await revealAuthenticatorSecret(setupId)
      if (!secret) {
        await sleep(400)
        continue
      }
      tabId = setupId
      const version = await checkLocalWrite(record)
      const key = authenticatorBackupKey(record)
      await chrome.storage.local.set({ [key]: { secret, version, confirmed: false } })
      try {
        await exec(tabId, 'clickDialogContinue').catch(() => {})
        await sleep(600)
        const otp = await authenticatorCode(secret)
        if (!otp?.value) throw new Error('2FA 种子无法生成动态码。')
        say('totp', '已暂存 2FA 种子，正在提交动态码。')
        const submitted = await exec(tabId, 'submitTOTP', otp.value)
        if (submitted !== 'submitted') throw new Error('未能提交验证器动态码。')
        await sleep(1200)
        await exec(tabId, 'clickDialogContinue').catch(() => {})
        await exec(tabId, 'clickNotNow').catch(() => {})
        const confirmed = await ensureSecurityPage(tabId, record, say, state => state.has2FA)
        await chrome.storage.local.set({ [key]: { secret, version, confirmed: true } })
        return { tabId: confirmed.tabId, secret, version }
      } catch (error) {
        throw Object.assign(new Error(error.message + ' 种子已暂存在本实例，请保留当前登录。'), { tabId })
      }
    }
  }
  throw new Error('未能读取 ChatGPT 显示的 2FA 种子。')
}

async function pageText(tabId) {
  try {
    return await exec(tabId, 'pageText') || ''
  } catch {
    return ''
  }
}

async function revokeSignInAppsViaApi(tabId) {
  await execMain(tabId, installSignInAppCapture)
  await exec(tabId, 'refreshSignInApps').catch(() => '')
  await sleep(400)
  await exec(tabId, 'refreshSignInApps', 'apps').catch(() => '')
  const captured = await waitForMainAuth(tabId, 8000)
  if (!captured) return { remaining: -1, revoked: 0 }
  return await execMain(tabId, revokeCapturedSignInApps) || { remaining: -1, revoked: 0 }
}

async function waitForMainAuth(tabId, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await execMain(tabId, capturedSignInAppAuth).catch(() => '') === 'ready') return true
    await sleep(200)
  }
  return false
}

async function clearSignInApps(tabId) {
  const progressTimeout = 15000
  let deadline = Date.now() + progressTimeout
  let remaining = -1
  let previousAction
  let acted = false
  while (Date.now() < deadline) {
    const state = await waitFor(tabId, 'updateSignInApps', previousAction, 3000, value => !!value)
    if (!state) continue
    if (state.count === 0) {
      if (!acted) return
      break
    }
    if (state.count > 0) {
      if (state.count < remaining) {
        previousAction = undefined
        deadline = Date.now() + progressTimeout
      }
      remaining = state.count
    }
    if (state.action !== 'wait') {
      previousAction = state.action
      acted = true
      deadline = Date.now() + progressTimeout
    }
    await sleep(400)
  }
  if (remaining > 0) {
    const api = await revokeSignInAppsViaApi(tabId)
    if (api.remaining === 0) remaining = 0
    else if (api.remaining > 0) remaining = api.remaining
  }
  if (acted || remaining === 0) {
    await updateTab(tabId, { url: securityURL })
    await waitLoaded(tabId)
    remaining = await waitFor(tabId, 'signInAppCount', undefined, progressTimeout, value => value === 0)
    if (remaining === 0) return
  }
  if (remaining > 0) throw new Error(`Sign in with ChatGPT 仍有 ${remaining} 个已授权应用，请在安全设置中检查撤销结果。`)
  throw new Error('未能读取 Sign in with ChatGPT 的授权应用数量，请在安全设置中确认。')
}

async function logoutOtherSessionsAndApps(tabId, record, say) {
  say('sessions', '正在退出其他登录会话。')
  await updateTab(tabId, { url: `${securityURL}?view=sessions` })
  await waitLoaded(tabId)
  let windowId = (await chrome.tabs.get(tabId)).windowId
  if (!(await exec(tabId, 'loggedInChatGPT').catch(() => false)) && (await hasEmailVerification(windowId, tabId) || await exec(tabId, 'sessionExpired').catch(() => false))) {
    tabId = await completeReauth(windowId, tabId, record, say)
    await updateTab(tabId, { url: `${securityURL}?view=sessions` })
    await waitLoaded(tabId)
  }
  await waitFor(tabId, 'settingsReady', undefined, 20000, value => value === true)
  if (!/Active sessions|活动会话|活跃会话/i.test(await pageText(tabId))) {
    await exec(tabId, 'openActiveSessions')
    await sleep(800)
  }
  const sessionDeadline = Date.now() + 30000
  let sessionResult
  while (Date.now() < sessionDeadline) {
    await exec(tabId, 'confirmSessionLogout')
    sessionResult = await waitFor(tabId, 'logoutOtherSessions', undefined, 4000, value => value && typeof value.loggedOut === 'number')
    if (!sessionResult) break
    if (!sessionResult.loggedOut) break
    await sleep(800)
  }
  if (!sessionResult) throw new Error('未能打开活动会话列表。')
  say('apps', '正在清空 Sign in with ChatGPT。')
  await updateTab(tabId, { url: securityURL }, true)
  await waitLoaded(tabId)
  windowId = (await chrome.tabs.get(tabId)).windowId
  if (!(await exec(tabId, 'loggedInChatGPT').catch(() => false)) && (await hasEmailVerification(windowId, tabId) || await exec(tabId, 'sessionExpired').catch(() => false))) {
    tabId = await completeReauth(windowId, tabId, record, say)
    await updateTab(tabId, { url: securityURL })
    await waitLoaded(tabId)
  }
  await waitFor(tabId, 'settingsReady', undefined, 20000, value => value === true)
  await clearSignInApps(tabId)
  return tabId
}

async function verifyOfficialEmail(tabId, email) {
  await updateTab(tabId, { url: accountURL })
  await waitLoaded(tabId)
  const current = await waitFor(tabId, 'accountEmail', undefined, 12000, value => typeof value === 'string' && !!value)
  if (typeof current !== 'string' || current.trim().toLowerCase() !== email.trim().toLowerCase()) {
    throw new Error('官网账号与 Ant 本机记录不匹配。已保留当前登录。')
  }
}

export async function runChatGPTEmailSetup({ windowId, record, onStatus }) {
  workTabIds.clear()
  currentWorkTabId = undefined
  const say = (step, message) => onStatus?.({ step, message, ...(currentWorkTabId && { tabId: currentWorkTabId }) })
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  await checkLocalWrite(record)
  let pendingPassword = await checkPasswordBackup(record)
  await checkAuthenticatorBackup(record)
  await resolveTotpSecret(record)
  say('login', '正在检查 ChatGPT 是否已经登录。')
  let tabId = await createBackgroundTab(windowId, chatURL)
  currentWorkTabId = tabId
  say('login', '正在后台检查 ChatGPT 登录状态。')
  const alreadyIn = await exec(tabId, 'loggedInChatGPT').catch(() => false)
  const pendingCode = await waitForLoginNext(windowId, tabId, 1500, ['email-code'])
  let verifiedPassword = false
  if (alreadyIn) {
    say('login', '已经登录，直接检查密码和 2FA。')
  } else if (pendingCode.state === 'email-code') {
    say('login', '已有验证码页，继续接码登录。')
    tabId = await completeEmailCode(windowId, pendingCode.tabId, record, say)
  } else {
    const login = await loginWithEmail(tabId, record.email, say, pendingPassword)
    if (login === 'code') {
      tabId = await completeEmailCode(windowId, tabId, record, say)
    } else if (login?.passwordVerifiedTabId) {
      tabId = login.passwordVerifiedTabId
      verifiedPassword = true
    } else {
      say('login', '当前标签页已登录 ChatGPT。')
    }
  }
  await verifyOfficialEmail(tabId, record.email)
  if (verifiedPassword) {
    await recoverVerifiedPassword(record, pendingPassword)
    pendingPassword = undefined
    say('password', '暂存密码已通过官网登录核对并保存到 Ant。')
  }
  const added = await addPassword(tabId, pendingPassword?.password || generatePassword(), record, say, pendingPassword)
  tabId = added.tabId
  const authenticator = await addAuthenticator(tabId, record, say)
  if (authenticator) {
    say('sync', '正在把已确认的 2FA 保存到 Ant。')
    const applied = await notifyAntEmailSetupApplied({
      email: record.email, site: record.site, recordId: record.recordId, recordUid: record.recordUid,
      version: authenticator.version, totpSecret: authenticator.secret,
    })
    requireConfirmedSave(applied, '2FA')
    tabId = authenticator.tabId
  } else if (!added.passwordSaved) {
    say('done', '密码和 2FA 均已就绪，没有新的写入。已保留当前会话和授权。')
    return
  }
  await checkLocalWrite(record, { password: added.password, totpSecret: authenticator?.secret })
  if (authenticator) await chrome.storage.local.remove(authenticatorBackupKey(record)).catch(() => {})
  await logoutOtherSessionsAndApps(tabId, record, say)
  say('done', '本次修改已保存到 Ant。其他会话已退出，Sign in with ChatGPT 已清空。')
}
