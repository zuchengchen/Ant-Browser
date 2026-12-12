import { pageCall } from './pages.js'
import { authenticatorCode, extractAuthenticatorSecret, generatePassword } from './totp.js'
import { mailboxLine } from './stage.js'
import { notifyAntEmailSetupApplied } from './sync.js'

export const steps = [
  ['login', '打开 ChatGPT 并用邮箱登录'],
  ['verify', '到 Hotmail 接码页读取验证码'],
  ['password', '添加 ChatGPT 登录密码'],
  ['totp', '开启验证器并保存种子'],
  ['sync', '把密码和 2FA 写回 KeyPouch'],
]

export const hotmailURL = 'https://hotmail-auth2-reader.onrender.com/'
const chatURL = 'https://chatgpt.com/'
const loginURL = 'https://chatgpt.com/auth/login'
const securityURL = 'https://chatgpt.com/settings/security'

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
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('script-timeout')), 15000) }),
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
  const tabs = await chrome.tabs.query({ windowId })
  const existing = tabs.find(tab => (tab.url || '').startsWith(url.split('?')[0]))
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { url, active: false })
    return existing.id
  }
  const created = await chrome.tabs.create({ windowId, url, active: false })
  return created.id
}

export function isChatGPTTab(url) {
  try {
    const href = new URL(url)
    return href.protocol === 'https:' && (href.hostname === 'chatgpt.com' || href.hostname === 'auth.openai.com')
  } catch {
    return false
  }
}

async function chatTab(windowId, sourceTabId) {
  if (Number.isInteger(sourceTabId)) {
    try {
      const tab = await chrome.tabs.get(sourceTabId)
      if (tab.windowId === windowId && isChatGPTTab(tab.url || tab.pendingUrl || '')) return tab.id
    } catch { /* fall through */ }
  }
  const tabs = await chrome.tabs.query({ windowId })
  const existing = tabs.find(tab => isChatGPTTab(tab.url || ''))
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { url: chatURL, active: true })
    return existing.id
  }
  const created = await chrome.tabs.create({ windowId, url: chatURL, active: true })
  return created.id
}

async function loginWithEmail(tabId, email, say) {
  await waitLoaded(tabId)
  if (await exec(tabId, 'loggedInChatGPT').catch(() => false)) return 'logged-in'
  say('login', '正在打开 ChatGPT 登录页。')
  const href = (await chrome.tabs.get(tabId)).url || ''
  if (!/\/auth\/login/i.test(href) && !/auth\.openai\.com/.test(href)) {
    await chrome.tabs.update(tabId, { url: loginURL })
    await waitLoaded(tabId)
  }
  await waitFor(tabId, 'clickLogin', undefined, 8000, value => value === true)
  const emailReady = await waitFor(tabId, 'loginState', undefined, 20000, value => value === 'email' || value === 'email-code')
  if (emailReady === 'email-code') return 'code'
  if (emailReady !== 'email') throw new Error('未找到 ChatGPT 邮箱登录框。')
  say('login', `正在输入邮箱 ${email}。`)
  const filled = await exec(tabId, 'fillEmail', email)
  if (filled !== 'filled') throw new Error('未能填入登录邮箱。')
  await exec(tabId, 'clickContinue')
  const next = await waitFor(tabId, 'loginState', undefined, 25000, value => value === 'email-code' || value === 'password' || value === 'totp')
  if (next === 'email-code') return 'code'
  if (next === 'password') throw new Error('OpenAI 要求密码登录，请改用「登录 GPT」。')
  if (await exec(tabId, 'loggedInChatGPT').catch(() => false)) return 'logged-in'
  throw new Error('提交邮箱后未出现验证码页。')
}

async function readHotmailCode(windowId, record, say) {
  const line = mailboxLine(record.rawInfo, record.email)
  if (!line) throw new Error('原始信息缺少可用的邮箱|密码|令牌|客户端 ID。')
  say('verify', '正在打开 Hotmail 接码页。')
  const tabId = await openOrReuse(windowId, hotmailURL)
  await waitLoaded(tabId, 25000)
  const filled = await waitFor(tabId, 'hotmailFill', line, 15000, value => value === 'filled')
  if (filled !== 'filled') throw new Error('未能把原始信息填入接码页。')
  await exec(tabId, 'hotmailRead')
  say('verify', '已点击 Read Mail，正在等待验证码。')
  const deadline = Date.now() + 180000
  while (Date.now() < deadline) {
    const code = await exec(tabId, 'hotmailCode').catch(() => '')
    if (code) return { tabId, code }
    await sleep(3000)
    await exec(tabId, 'hotmailRead').catch(() => {})
  }
  throw new Error('接码页在时限内没有出现 6 位验证码。')
}

async function submitEmailCode(tabId, code, say) {
  say('verify', `已取得验证码 ${code}，正在提交。`)
  await waitLoaded(tabId)
  await waitFor(tabId, 'verificationState', undefined, 20000, value => value === 'code')
  const filled = await exec(tabId, 'submitVerificationCode', code)
  if (filled === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
  if (filled !== 'submitted' && filled !== 'not-filled') throw new Error('未能提交邮箱验证码。')
  if (filled === 'not-filled') throw new Error('验证码未能填入验证框。')
  const loggedIn = await waitFor(tabId, 'loggedInChatGPT', undefined, 30000, value => value === true)
  if (!loggedIn) throw new Error('提交验证码后尚未确认 ChatGPT 已登录。')
}

async function addPassword(tabId, password, say) {
  say('password', '正在打开安全设置并添加密码。')
  await chrome.tabs.update(tabId, { url: securityURL, active: true })
  await waitLoaded(tabId)
  const state = await waitFor(tabId, 'securityState', undefined, 20000, value => value?.ready)
  if (!state?.ready) throw new Error('未能打开 ChatGPT 安全设置。')
  if (state.canAddPassword || state.canChangePassword) {
    await exec(tabId, 'clickAddPassword')
    const submitted = await waitFor(tabId, 'submitNewPassword', password, 12000, value => value === 'submitted')
    if (submitted !== 'submitted') throw new Error('未能提交 ChatGPT 登录密码。')
    await sleep(1500)
  } else if (!state.hasPassword) {
    throw new Error('安全设置中没有添加或修改密码的入口。')
  }
}

async function addAuthenticator(tabId, say) {
  say('totp', '正在开启验证器。')
  await chrome.tabs.update(tabId, { url: securityURL, active: true })
  await waitLoaded(tabId)
  const state = await waitFor(tabId, 'securityState', undefined, 20000, value => value?.ready)
  if (state?.has2FA && !state.canEnable2FA) {
    throw new Error('账号已开启 2FA，无法读取现有种子。请先在官网关闭后再试。')
  }
  await exec(tabId, 'clickEnable2FA')
  await sleep(800)
  await exec(tabId, 'reveal2FASecret').catch(() => {})
  const secret = await waitFor(tabId, 'read2FASecret', undefined, 15000, value => !!value)
  const normalized = extractAuthenticatorSecret(secret) || secret
  if (!normalized) throw new Error('未能读取 ChatGPT 显示的 2FA 种子。')
  const otp = await authenticatorCode(normalized)
  if (!otp?.value) throw new Error('2FA 种子无法生成动态码。')
  say('totp', '已读取 2FA 种子，正在提交动态码。')
  const submitted = await exec(tabId, 'submitTOTP', otp.value)
  if (submitted !== 'submitted') throw new Error('未能提交验证器动态码。')
  await sleep(1200)
  return normalized
}

export async function runChatGPTEmailSetup({ api, windowId, record, sourceTabId, onStatus }) {
  const say = (step, message) => onStatus?.({ step, message })
  say('login', '正在开始 GPT 邮箱登录。')
  const tabId = await chatTab(windowId, sourceTabId)
  const login = await loginWithEmail(tabId, record.email, say)
  if (login === 'code') {
    const { code } = await readHotmailCode(windowId, record, say)
    await submitEmailCode(tabId, code, say)
  } else {
    say('login', '当前标签页已登录 ChatGPT。')
  }
  const password = generatePassword()
  await addPassword(tabId, password, say)
  const totpSecret = await addAuthenticator(tabId, say)
  say('sync', '正在把密码和 2FA 写回 KeyPouch。')
  const applied = await notifyAntEmailSetupApplied({
    email: record.email, site: record.site, recordId: record.recordId, password, totpSecret,
  })
  if (!applied?.ok) throw new Error('未能把密码和 2FA 交给本机 Ant。')
  if (applied.secretsError) {
    say('sync', '已交给本机 Ant 写回 KeyPouch。')
  } else {
    say('done', '已登录 ChatGPT，并更新 KeyPouch 的密码和 2FA。')
  }
  return { password, totpSecret, applied }
}
