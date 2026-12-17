import { pageCall } from './pages.js'
import { authenticatorCode } from './totp.js'
import { extractEmailAddress, sameEmailAddress } from './stage.js'
import { notifyAntRebindApplied } from './keypouch-sync.js'

export const steps = [
  ['login', '检查并登录 GPT 账号'],
  ['account', '修改 ChatGPT 账号邮箱'],
  ['verify', '到接码地址读取验证码'],
  ['sync', '保存本机账号名和实例名'],
  ['relogin', '登录 GPT 账号'],
  ['billing', '修改收据邮箱和账单邮箱'],
  ['sessions', '退出其他登录会话'],
  ['apps', '清空 Sign in with ChatGPT'],
]

export class SignupLoginError extends Error {
  constructor(email) {
    super(`OpenAI 把 ${email} 当成新注册账号。`)
    this.name = 'SignupLoginError'
    this.code = 'signup'
    this.email = email
  }
}

export function loginEmailsForRebind(mailbox) {
  const emails = []
  for (const value of [mailbox?.gptEmail, mailbox?.outlookEmail]) {
    const email = String(value || '').trim()
    if (!email || emails.some(item => item.toLowerCase() === email.toLowerCase())) continue
    emails.push(email)
  }
  return emails
}

// While 登录 GPT is filling a form, this plugin must not type or submit on the
// same OpenAI page. A second fill interrupts that run and can time the request out.
export function rebindLoginAssistAction(kind, pickerOpen = false) {
  if (kind === 'email-code') return 'openPasswordLogin'
  if (pickerOpen) return ''
  if (kind === 'error') return 'clickTryAgain'
  if (kind === 'password') return 'submitPassword'
  if (kind === 'totp') return 'submitTotp'
  return ''
}

export function verificationEmailTarget(text, mailbox) {
  const blob = String(text || '').toLowerCase()
  const outlook = String(mailbox?.outlookEmail || '').trim().toLowerCase()
  const gpt = String(mailbox?.gptEmail || '').trim().toLowerCase()
  const hasOutlook = !!outlook && blob.includes(outlook)
  const hasGpt = !!gpt && gpt !== outlook && blob.includes(gpt)
  if (hasOutlook && !hasGpt) return 'outlook'
  if (hasGpt && !hasOutlook) return 'gpt'
  if (hasOutlook) return 'outlook'
  return ''
}

export function receiptEmailAction(state) {
  if (!state) return 'wait'
  if (state.canEdit) return state.matches && state.enabled ? 'keep' : 'edit'
  if (state.pageReady) return 'skip'
  return 'wait'
}

export async function waitForReceiptEmailAction(readState, options = {}) {
  const timeout = options.timeout ?? 12000
  const settle = options.settle ?? 2500
  const pause = options.sleep ?? sleep
  const now = options.now ?? Date.now
  const deadline = now() + timeout
  let last
  let skipSince
  while (now() < deadline) {
    try {
      last = await readState()
      const action = receiptEmailAction(last)
      if (action === 'keep' || action === 'edit') return { action, state: last }
      if (action === 'skip') {
        skipSince ??= now()
        if (now() - skipSince >= settle) return { action: 'skip', state: last }
      } else {
        skipSince = undefined
      }
    } catch {
      skipSince = undefined
    }
    await pause(400)
  }
  const action = receiptEmailAction(last)
  return { action: action === 'keep' || action === 'edit' ? action : 'skip', state: last }
}

function isSignupLoginError(error) {
  return error instanceof SignupLoginError || error?.code === 'signup' || error?.name === 'SignupLoginError'
}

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
    } catch {
      /* tab still loading or isolated world not ready */
    }
    await sleep(400)
  }
  return last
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
  if (acted) {
    await chrome.tabs.update(tabId, { url: securityURL })
    await waitLoaded(tabId)
    remaining = await waitFor(tabId, 'signInAppCount', undefined, progressTimeout, value => value === 0)
    if (remaining === 0) return
  }
  if (remaining > 0) throw new Error(`Sign in with ChatGPT 仍有 ${remaining} 个已授权应用，请在安全设置中检查撤销结果。`)
  throw new Error('未能读取 Sign in with ChatGPT 的授权应用数量，请在安全设置中确认。')
}

export function isChatGPTRebindTab(url) {
  try {
    const href = new URL(url)
    if (href.protocol !== 'https:') return false
    if (href.hostname === 'chatgpt.com') return !/^\/auth\/logout/i.test(href.pathname)
    return href.hostname === 'auth.openai.com'
  } catch {
    return false
  }
}

export function isBlankRebindTab(url) {
  const raw = String(url || '').trim()
  if (!raw) return false
  if (raw === 'about:blank' || raw === 'about:newtab') return true
  try {
    const href = new URL(raw)
    if (href.protocol === 'about:') return href.pathname === 'blank' || href.pathname === 'newtab' || href.href === 'about:blank'
    if (href.protocol === 'chrome:') {
      const host = href.hostname || href.host
      return host === 'newtab' || host === 'new-tab-page' || host === 'new-tab-page-third-party' || host === 'newtab-host'
    }
  } catch {
    return false
  }
  return false
}

export function isRebindPluginTab(tabOrUrl) {
  const href = typeof tabOrUrl === 'string' ? tabOrUrl : String(tabOrUrl?.url || tabOrUrl?.pendingUrl || '')
  const title = typeof tabOrUrl === 'object' && tabOrUrl ? String(tabOrUrl.title || '') : ''
  if (/换绑 Outlook/i.test(title)) return true
  try {
    const parsed = new URL(href)
    return parsed.protocol === 'chrome-extension:' && /\/(?:panel|runner|handoff)\.html$/i.test(parsed.pathname)
  } catch {
    return false
  }
}

export function canAdoptTabForRebind(tab) {
  if (!tab?.id || isRebindPluginTab(tab)) return false
  const href = tab.url || tab.pendingUrl || ''
  return isChatGPTRebindTab(href) || isBlankRebindTab(href)
}

export function chatgptTabForRebind(tabs, url, existingId, preferredId) {
  const prefix = String(url || '').split('?')[0]
  const listed = id => tabs.find(tab => tab.id === id)
  const usable = tab => canAdoptTabForRebind(tab)
  if (Number.isInteger(existingId) && listed(existingId) && usable(listed(existingId))) return existingId
  const preferred = listed(preferredId)
  if (usable(preferred)) return preferred.id
  const exact = tabs.find(tab => (tab.url || tab.pendingUrl || '').startsWith(prefix))
  if (exact?.id && !isRebindPluginTab(exact)) return exact.id
  const active = tabs.find(tab => tab.active && usable(tab))
  if (active) return active.id
  return tabs.find(usable)?.id ?? null
}

async function openOrReuse(windowId, url, existing, preferredTabId) {
  const prefix = String(url || '').split('?')[0]
  if (Number.isInteger(existing)) {
    try {
      const current = await chrome.tabs.get(existing)
      if (!isRebindPluginTab(current)) {
        await chrome.tabs.update(existing, { url })
        return existing
      }
    } catch { /* recreate */ }
  }
  const tabs = await chrome.tabs.query({ windowId })
  if (/^https:\/\/chatgpt\.com\//.test(prefix)) {
    const chosen = chatgptTabForRebind(tabs, url, existing, preferredTabId)
    if (chosen) {
      const tab = tabs.find(item => item.id === chosen)
      if (tab && (tab.url || '') !== url) await chrome.tabs.update(chosen, { url })
      return chosen
    }
    if (Number.isInteger(preferredTabId)) {
      const preferred = tabs.find(item => item.id === preferredTabId)
      if (preferred && canAdoptTabForRebind(preferred)) {
        try {
          await chrome.tabs.update(preferredTabId, { url })
          return preferredTabId
        } catch { /* create a ChatGPT tab */ }
      }
    }
  } else {
    const found = tabs.find(tab => (tab.url || '').startsWith(prefix))
    if (found?.id) {
      if (found.url !== url) await chrome.tabs.update(found.id, { url })
      return found.id
    }
  }
  const tab = await chrome.tabs.create({ windowId, url, active: false })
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

export async function runChatGPTRebind({ api, windowId, mailbox, onStatus, sourceTabId }) {
  const say = (step, message) => onStatus?.({ step, message })
  if (!mailbox?.outlookEmail) throw new Error('实例尚未同步 Outlook 邮箱，请从 Ant 账号列表打开对应实例。')

  const from = mailbox.gptEmail || extractEmailAddress(mailbox.accountName)
  if (!from || !mailbox.site || !Number.isSafeInteger(mailbox.recordId) || mailbox.recordId <= 0) {
    throw pauseRebind('实例缺少原邮箱或绑定记录，请重新同步。')
  }
  let binding = await prepareRebind(mailbox, from)
  await closeAuthTabs()
  await closeSignupAndLoginTabs(windowId)
  const login = await ensureChatGPTLogin(windowId, mailbox, say, sourceTabId)
  let chatTab = login.tabId
  if (login.signedIn) binding = await prepareRebind(mailbox, from, binding.recordUid)

  let account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 8000, value => value?.current)
  if (!account?.matches) {
    if (!account?.canChange) throw new Error('账号设置页没有「Change email」按钮。')
    for (let attempt = 0; attempt < 2 && !account?.matches; attempt++) {
      if (!sameEmailAddress(account?.current, from)) throw pauseRebind('无法核对官网账号与实例原邮箱。')
      say('account', `正在把账号邮箱改为 ${mailbox.outlookEmail}。`)
      const existingForm = await exec(chatTab, 'verificationState').catch(() => '')
      if (existingForm === 'code') {
        if (verificationEmailTarget(await pageText(chatTab), mailbox) === 'outlook') break
        say('account', '登录验证码发到原邮箱，正在改用密码登录。')
        if (!await submitEmailChangeAuth(chatTab, mailbox)) {
          throw new Error('未能在 OpenAI 密码页提交实例密码。')
        }
        const resumed = await waitForSettingsResume(180000)
        if (resumed?.tabId) chatTab = resumed.tabId
        else {
          chatTab = await openOrReuse(windowId, accountURL, chatTab, sourceTabId)
          await waitLoaded(chatTab)
          await waitFor(chatTab, 'accountPageReady', undefined, 20000, value => value === true)
        }
        account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 8000, value => value?.current)
        await closeDisposableTabs(windowId, [chatTab], mailbox.emailCodeURL)
        continue
      }
      const beforeAuth = new Set((await authTabs(true)).map(tab => tab.id))
      await exec(chatTab, 'openChangeEmail')
      const formState = await waitFor(chatTab, 'verificationState', undefined, 12000, value => value === 'email' || value === 'code')
      if (formState === 'code') {
        if (verificationEmailTarget(await pageText(chatTab), mailbox) === 'outlook') break
        say('account', '登录验证码发到原邮箱，正在改用密码登录。')
        if (!await submitEmailChangeAuth(chatTab, mailbox)) {
          throw new Error('未能在 OpenAI 密码页提交实例密码。')
        }
        const resumed = await waitForSettingsResume(180000)
        if (resumed?.tabId) chatTab = resumed.tabId
        else {
          chatTab = await openOrReuse(windowId, accountURL, chatTab, sourceTabId)
          await waitLoaded(chatTab)
          await waitFor(chatTab, 'accountPageReady', undefined, 20000, value => value === true)
        }
        account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 8000, value => value?.current)
        await closeDisposableTabs(windowId, [chatTab], mailbox.emailCodeURL)
        continue
      }
      if (formState !== 'email') throw new Error('未能打开更换邮箱表单。')
      const submitted = await exec(chatTab, 'submitNewEmail', mailbox.outlookEmail)
      if (submitted !== 'submitted') throw new Error('未能提交新的 Outlook 邮箱。')
      say('verify', '已提交新邮箱，正在确认是否需要重新登录。')
      const auth = await waitForNewAuthTab(beforeAuth, 15000, true)
      if (auth) {
        const identityInbox = isEmailVerificationURL(auth.url || '')
        const target = identityInbox ? verificationEmailTarget(await pageText(auth.id), mailbox) : 'gpt'
        if (!identityInbox || target === 'gpt' || target === '') {
          say('account', identityInbox ? '登录验证码发到原邮箱，正在改用密码登录。' : '改邮箱需要验证身份，正在原密码页提交登录。')
          if (!await submitEmailChangeAuth(auth.id, mailbox)) {
            throw new Error('未能在 OpenAI 密码页提交实例密码。')
          }
          const resumed = await waitForSettingsResume(180000)
          if (resumed?.tabId) chatTab = resumed.tabId
          else {
            chatTab = await openOrReuse(windowId, accountURL, chatTab, sourceTabId)
            await waitLoaded(chatTab)
            await waitFor(chatTab, 'accountPageReady', undefined, 20000, value => value === true)
          }
          account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 8000, value => value?.current)
          await closeDisposableTabs(windowId, [chatTab], mailbox.emailCodeURL)
          continue
        }
      }
      break
    }
    if (!account?.matches) {
      const verified = await submitInboxVerification(chatTab, windowId, mailbox, say)
      chatTab = verified.tabId
      account = verified.account
      if (!account?.matches && !verified.signedOut) {
        throw new Error('提交验证码后，账号邮箱尚未变为 Outlook 邮箱。')
      }
    }
  }

  // A sign-out following verification does not establish the new identity.
  // In that case wait for the settings page of the new session before saving.
  let saved = account?.matches ? await syncMailboxToKeyPouch(mailbox, say, account, binding) : null

  await closeLeftoverLoginTabs(windowId)
  say('relogin', `正在用 ${mailbox.outlookEmail} 登录 GPT。`)
  account = null
  for (let attempt = 0; attempt < 2 && !account?.matches; attempt++) {
    if (attempt) say('relogin', '登录尚未完成，正在再次通过「登录 GPT」登录。')
    chatTab = await loginWithGPT(chatTab, mailbox.outlookEmail, windowId, say, 'relogin', sourceTabId, mailbox)
    chatTab = await openOrReuse(windowId, accountURL, chatTab, sourceTabId)
    await waitLoaded(chatTab)
    if (await waitFor(chatTab, 'loginRequired', undefined, 4000, value => value === true) === true) continue
    await waitFor(chatTab, 'accountPageReady', undefined, 20000, value => value === true)
    account = await waitFor(chatTab, 'accountEmailState', mailbox.outlookEmail, 20000, value => value?.matches)
  }
  if (!account?.matches || !sameEmailAddress(account.current, mailbox.outlookEmail)) {
    throw pauseRebind('登录后未能确认官网账号已使用新邮箱。')
  }
  const loginNote = saved ? '' : '本次登录早于换绑保存，未回填登录状态。请重新验证。'
  if (!saved) saved = await syncMailboxToKeyPouch(mailbox, say, account, binding)

  say('billing', '正在检查收据邮箱和账单邮箱。')
  await chrome.tabs.update(chatTab, { url: billingURL })
  await waitLoaded(chatTab)
  await waitFor(chatTab, 'settingsReady', undefined, 20000, value => value === true)
  await exec(chatTab, 'dismissUnrelatedDialogs')
  await sleep(400)
  const receiptsDecision = await waitForReceiptEmailAction(
    () => exec(chatTab, 'receiptEmailState', mailbox.outlookEmail),
  )
  if (receiptsDecision.action === 'edit') {
    await exec(chatTab, 'openReceiptEditor')
    const opened = await waitFor(chatTab, 'receiptDialogReady', undefined, 8000, value => value === true)
    if (opened === true) {
      const savedReceipt = await exec(chatTab, 'submitReceiptEmail', mailbox.outlookEmail)
      if (savedReceipt !== 'submitted') throw new Error('未能保存 Email future receipts。')
      const receipts = await waitFor(chatTab, 'receiptEmailState', mailbox.outlookEmail, 20000, value => value?.enabled)
      if (!receipts?.enabled) throw new Error('保存后 Email future receipts 尚未开启。')
    } else if (!receiptsDecision.state?.enabled) {
      throw new Error('未能打开 Email future receipts 表单。')
    }
  } else if (receiptsDecision.action === 'skip') {
    say('billing', '账单页没有收据邮箱修改入口，跳过收据邮箱。')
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

  saved = await syncMailboxToKeyPouch(mailbox, say, account, saved, true)
  say('sessions', '正在退出其他登录会话。')
  await chrome.tabs.update(chatTab, { url: `${securityURL}?view=sessions` })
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
  await chrome.tabs.update(chatTab, { url: securityURL })
  await waitLoaded(chatTab)
  await waitFor(chatTab, 'settingsReady', undefined, 20000, value => value === true)
  await clearSignInApps(chatTab)

  await closeDisposableTabs(windowId, [chatTab], mailbox.emailCodeURL, true)
  say('done', `已完成。账号和账单邮箱为 ${mailbox.outlookEmail}，其他会话已退出，Sign in with ChatGPT 为 0。${saved.note}${loginNote}`)
  return true
}

async function ensureChatGPTLogin(windowId, mailbox, say, sourceTabId) {
  say('login', '正在检查 ChatGPT 是否已登录。')
  let chatTab = await openOrReuse(windowId, accountURL, undefined, sourceTabId)
  say('login', '已打开账号设置标签页，正在等待页面就绪。')
  await waitLoaded(chatTab)
  const signedIn = await waitFor(chatTab, 'loginRequired', undefined, 4000, value => value === true) === true
    || await waitFor(chatTab, 'accountPageReady', undefined, 8000, value => value === true) !== true
  if (signedIn) {
    say('login', '尚未登录，正在通过「登录 GPT」登录。')
    const emails = loginEmailsForRebind(mailbox)
    let lastError
    for (let i = 0; i < emails.length; i++) {
      try {
        chatTab = await loginWithGPT(chatTab, emails[i], windowId, say, 'login', sourceTabId, mailbox)
        lastError = null
        break
      } catch (error) {
        lastError = error
        const next = emails[i + 1]
        if (isSignupLoginError(error) && next) {
          say('login', `${emails[i]} 被 OpenAI 当成新注册，改用 ${next} 登录。`)
          await closeSignupAndLoginTabs(windowId)
          continue
        }
        throw error
      }
    }
    if (lastError) throw lastError
    chatTab = await openOrReuse(windowId, accountURL, chatTab, sourceTabId)
    await waitLoaded(chatTab)
  }
  const ready = await waitFor(chatTab, 'accountPageReady', undefined, 20000, value => value === true)
  if (ready !== true) throw new Error('账号设置页未就绪。')
  say('login', '已登录 ChatGPT。')
  return { tabId: chatTab, signedIn }
}

function pauseRebind(message) {
  const error = new Error(message + ' 已暂停并保留其他会话和授权，请核对后重试。')
  error.pauseRebind = true
  return error
}

function requireRebindReply(reply) {
  if (reply?.bindingRequired === true) throw pauseRebind('请从 Ant 账号列表打开对应实例。')
  if (reply?.conflict === true) throw pauseRebind('账号绑定或同步冲突，请检查同步中心。')
  if (reply?.saveFailed === true) throw pauseRebind('本机保存失败，请检查账号库是否解锁、磁盘和同步状态。')
  if (reply?.ok !== true) throw pauseRebind('Ant 未确认本机状态，请检查版本和账号列表。')
}

async function prepareRebind(mailbox, from, recordUid) {
  const binding = await notifyAntRebindApplied({
    from, to: mailbox.outlookEmail, site: mailbox.site, recordId: mailbox.recordId,
    profileId: mailbox.profileId, recordUid, preflight: true, checkOnly: true,
  })
  requireRebindReply(binding)
  if (binding.localReady !== true || !binding.recordUid || recordUid && binding.recordUid !== recordUid ||
      !Number.isSafeInteger(binding.version) || binding.version <= 0) {
    throw pauseRebind('请从 Ant 账号列表打开对应实例。')
  }
  return binding
}

export async function syncMailboxToKeyPouch(mailbox, say, account, { recordUid, version }, checkOnly = false) {
  if (!account?.matches || !sameEmailAddress(account.current, mailbox.outlookEmail)) {
    throw pauseRebind('官网尚未确认新邮箱。')
  }
  say('sync', checkOnly ? '正在核对本机保存结果。' : '正在保存本机账号。')
  const ant = await notifyAntRebindApplied({
    from: mailbox.gptEmail || extractEmailAddress(mailbox.accountName),
    to: mailbox.outlookEmail, site: mailbox.site, recordId: mailbox.recordId,
    profileId: mailbox.profileId, recordUid, version, checkOnly,
  })
  requireRebindReply(ant)
  if (ant.localCommitted !== true || ant.localSaved !== true || ant.usernameError ||
      ant.recordUid !== recordUid || !Number.isSafeInteger(ant.version) || ant.version < version ||
      !checkOnly && ant.version > version + 1 || typeof ant.pending !== 'boolean' ||
      !sameEmailAddress(extractEmailAddress(ant.profileName), mailbox.outlookEmail)) {
    throw pauseRebind('Ant 未确认本机账号和实例凭据均已保存，请检查账号列表后重试。')
  }
  const note = ant.pending ? '已保存到本机账号列表，仍待同步。' : '已保存到本机账号列表。'
  say('sync', note)
  return { note, recordUid, version: ant.version }
}

async function pageText(tabId) {
  try {
    return await exec(tabId, 'pageText') || ''
  } catch {
    return ''
  }
}

async function findLoggedInTab(expectedEmail) {
  for (const tab of await chrome.tabs.query({})) {
    if (!(tab.url || '').startsWith('https://chatgpt.com/')) continue
    if (/^https:\/\/chatgpt\.com\/auth\//i.test(tab.url || '')) continue
    try {
      if (!await exec(tab.id, 'loggedInChatGPT')) continue
      if (!expectedEmail) return tab.id
      const state = await exec(tab.id, 'accountEmailState', expectedEmail).catch(() => null)
      if (state?.matches) return tab.id
    } catch { /* keep looking */ }
  }
  return null
}

async function confirmLoggedInEmail(tabId, email) {
  try {
    await chrome.tabs.update(tabId, { url: accountURL })
    await waitLoaded(tabId)
    if (await exec(tabId, 'loginRequired').catch(() => false)) return null
    const state = await waitFor(tabId, 'accountEmailState', email, 8000, value => value?.matches || value?.current)
    return state?.matches ? tabId : null
  } catch {
    return null
  }
}

export function isLoginGPTPickerURL(url) {
  try {
    const href = new URL(url)
    return href.protocol === 'chrome-extension:' && /\/accounts\.html$/i.test(href.pathname)
  } catch {
    return false
  }
}

async function closeLoginGPTPickerTabs(windowId) {
  const query = Number.isInteger(windowId) ? { windowId } : {}
  for (const tab of await chrome.tabs.query(query)) {
    const href = tab.url || tab.pendingUrl || ''
    if (!tab.id) continue
    if (tab.title === '登录 GPT · Ant Browser' || isLoginGPTPickerURL(href)) {
      await chrome.tabs.remove(tab.id).catch(() => {})
    }
  }
}

async function loginGPTPickerOpen(windowId) {
  const query = Number.isInteger(windowId) ? { windowId } : {}
  return (await chrome.tabs.query(query)).some(tab => {
    const href = tab.url || tab.pendingUrl || ''
    return tab.title === '登录 GPT · Ant Browser' || isLoginGPTPickerURL(href)
  })
}

async function switchVisibleInboxToPassword(mailbox, pickerOpen = false) {
  for (const tab of await chrome.tabs.query({})) {
    const href = tab.url || tab.pendingUrl || ''
    if (!tab.id || !/^https:\/\/(?:chatgpt\.com|auth\.openai\.com)\//i.test(href)) continue
    if (/^https:\/\/chatgpt\.com\/auth\/logout/i.test(href)) continue
    try {
      const kind = await exec(tab.id, 'authPageKind')
      const action = rebindLoginAssistAction(kind, pickerOpen)
      if (action === 'openPasswordLogin') await exec(tab.id, 'openPasswordLogin')
      else if (action === 'clickTryAgain') await exec(tab.id, 'clickTryAgain')
      else if (action === 'submitPassword' && mailbox?.gptPassword) {
        await exec(tab.id, 'submitAuthPassword', mailbox.gptPassword)
      } else if (action === 'submitTotp' && mailbox?.totpSecret) {
        const totp = await authenticatorCode(mailbox.totpSecret)
        if (totp?.value) await exec(tab.id, 'submitVerificationCode', totp.value)
      }
    } catch { /* tab navigated or script world not ready */ }
  }
}

async function finishLoginTabs(tabId, windowId, mailbox) {
  await closeAuthTabs()
  await closeSignupAndLoginTabs(windowId)
  await closeLoginGPTPickerTabs(windowId)
  await closeDisposableTabs(windowId, [tabId], mailbox?.emailCodeURL, true)
  return tabId
}

async function loginWithGPT(tabId, email, windowId, say, step = 'login', sourceTabId, mailbox) {
  const existing = await findLoggedInTab(email)
  if (existing) return finishLoginTabs(existing, windowId, mailbox)
  const session = await findLoggedInTab()
  if (session && await confirmLoggedInEmail(session, email)) return finishLoginTabs(session, windowId, mailbox)
  await closeSignupAndLoginTabs(windowId)
  await closeLoginGPTPickerTabs(windowId)
  await sleep(400)
  say(step, email ? `正在通过「登录 GPT」登录 ${email}。` : '正在通过「登录 GPT」登录账号。')
  let target
  try {
    const tab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId) : null
    const href = tab?.url || tab?.pendingUrl || ''
    if (tab?.id && isChatGPTRebindTab(href)) target = tab.id
  } catch { /* open a clean homepage */ }
  if (!target) target = await openOrReuse(windowId, chatURL, undefined, sourceTabId ?? tabId)
  await waitLoaded(target)
  await requestKeyPouchLogin(target, email)
  const deadline = Date.now() + 8 * 60_000
  let inspected = 0
  let signupSince = 0
  let requestedAt = Date.now()
  let lastNotice = Date.now()
  while (Date.now() < deadline) {
    const logged = await findLoggedInTab(email)
    if (logged) return finishLoginTabs(logged, windowId, mailbox)
    if (Date.now() - inspected > 3000) {
      inspected = Date.now()
      const any = await findLoggedInTab()
      if (any && await confirmLoggedInEmail(any, email)) return finishLoginTabs(any, windowId, mailbox)
    }
    const pickerOpen = await loginGPTPickerOpen(windowId)
    await switchVisibleInboxToPassword(mailbox, pickerOpen)
    if (step !== 'relogin' && await signupTabForEmail(email)) {
      signupSince ||= Date.now()
      if (Date.now() - signupSince >= 45_000) throw new SignupLoginError(email)
    } else {
      signupSince = 0
    }
    if (Date.now() - requestedAt > 15000 && !await findLoggedInTab()) {
      await requestKeyPouchLogin(target, email)
      requestedAt = Date.now()
    }
    if (Date.now() - lastNotice > 30000) {
      lastNotice = Date.now()
      say(step, `仍在等待「登录 GPT」完成 ${email || '账号'}。`)
    }
    await sleep(800)
  }
  throw new Error('等待「登录 GPT」超时。请登录后再点一次「换绑 Outlook」。')
}

async function closeAuthTabs() {
  for (const tab of await authTabs()) {
    await chrome.tabs.remove(tab.id).catch(() => {})
  }
}

export function isDisposableRebindURL(url, inboxURL) {
  const href = String(url || '')
  if (!href) return false
  if (href.startsWith('https://auth.openai.com/')) return true
  if (/^https:\/\/chatgpt\.com\/(?:auth|logout)(?:\/|$|\?)/i.test(href)) return true
  if (href.startsWith('ant-browser://chatgpt-rebind/')) return true
  try {
    const parsed = new URL(href)
    if (parsed.protocol === 'chrome-extension:' && /\/handoff\.html$/i.test(parsed.pathname)) return true
  } catch { /* keep checking the inbox origin */ }
  if (!inboxURL) return false
  try {
    return new URL(href).origin === new URL(inboxURL).origin
  } catch {
    return href.startsWith(String(inboxURL).split('?')[0])
  }
}

async function closeDisposableTabs(windowId, keep, inboxURL, unusedHomes = false) {
  const keepIds = new Set((keep || []).filter(id => Number.isInteger(id)))
  const query = Number.isInteger(windowId) ? { windowId } : {}
  for (const tab of await chrome.tabs.query(query)) {
    if (!tab.id || keepIds.has(tab.id)) continue
    const href = tab.url || tab.pendingUrl || ''
    if (isDisposableRebindURL(href, inboxURL) || unusedHomes && /^https:\/\/chatgpt\.com\/?(?:[?#].*)?$/i.test(href)) {
      await chrome.tabs.remove(tab.id).catch(() => {})
    }
  }
}

async function waitForNewAuthTab(beforeAuth, timeout, includeEmailVerification = false) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const nowAuth = await authTabs(includeEmailVerification)
    const fresh = nowAuth.find(tab => !beforeAuth.has(tab.id))
    if (fresh) return fresh
    await sleep(400)
  }
  return null
}

async function submitEmailChangeAuth(tabId, mailbox) {
  await waitLoaded(tabId)
  if (!mailbox.gptPassword) {
    await requestKeyPouchLogin(tabId, mailbox.gptEmail || mailbox.outlookEmail)
    return true
  }
  let passwordSent = false
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    let tab
    try { tab = await chrome.tabs.get(tabId) } catch { return true }
    const url = tab.url || ''
    if (!url.startsWith('https://auth.openai.com/') && !url.startsWith('https://chatgpt.com/')) {
      await sleep(400)
      continue
    }
    const kind = await exec(tabId, 'authPageKind').catch(() => 'other')
    if (url.startsWith('https://chatgpt.com/') && !['email-code', 'password', 'totp', 'totp-wait', 'error'].includes(kind)) return true
    if (kind === 'error') {
      passwordSent = false
      await exec(tabId, 'clickTryAgain').catch(() => {})
      await sleep(1000)
      continue
    }
    if (kind === 'email-code') {
      await exec(tabId, 'openPasswordLogin').catch(() => 'missing')
      passwordSent = false
      await sleep(400)
      continue
    }
    if (kind === 'password' && !passwordSent) {
      const submitted = await exec(tabId, 'submitAuthPassword', mailbox.gptPassword)
      if (submitted !== 'submitted') return false
      passwordSent = true
      await sleep(800)
      continue
    }
    if ((kind === 'totp' || kind === 'totp-wait') && mailbox.totpSecret) {
      if (kind === 'totp-wait') {
        await sleep(400)
        continue
      }
      const totp = await authenticatorCode(mailbox.totpSecret)
      if (!totp?.value) return false
      await exec(tabId, 'submitVerificationCode', totp.value)
      const waitNav = Date.now() + 8000
      while (Date.now() < waitNav) {
        let current
        try { current = await chrome.tabs.get(tabId) } catch { return true }
        if ((current.url || '').startsWith('https://chatgpt.com/')) return true
        const next = await exec(tabId, 'authPageKind').catch(() => 'other')
        if (next === 'error') break
        await sleep(400)
      }
      continue
    }
    if (kind !== 'password') await exec(tabId, 'continueAuthPassword').catch(() => {})
    await sleep(400)
  }
  try {
    return ((await chrome.tabs.get(tabId)).url || '').startsWith('https://chatgpt.com/')
  } catch {
    return true
  }
}

async function waitForSettingsResume(timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const verify = await emailVerificationTab()
    if (verify?.id) {
      try {
        if (await exec(verify.id, 'verificationState') === 'code') return { tabId: verify.id, state: 'code' }
      } catch { /* keep looking */ }
    }
    const tabs = await chrome.tabs.query({})
    for (const tab of tabs) {
      if (!(tab.url || '').startsWith('https://chatgpt.com/')) continue
      try {
        const state = await exec(tab.id, 'verificationState')
        if (state === 'code' || state === 'email') return { tabId: tab.id, state }
        const account = await exec(tab.id, 'accountEmailState', '')
        if (account?.canChange) return { tabId: tab.id, state: 'account', account }
      } catch { /* keep looking */ }
    }
    await sleep(500)
  }
  return null
}

function isEmailVerificationURL(url) {
  return /https:\/\/auth\.openai\.com\/email-verification(?:\/|\?|$)/i.test(String(url || ''))
}

async function emailVerificationTab() {
  return (await chrome.tabs.query({})).find(tab => isEmailVerificationURL(tab.url || tab.pendingUrl || ''))
}

async function closeLeftoverLoginTabs(windowId) {
  const query = Number.isInteger(windowId) ? { windowId } : {}
  for (const tab of await chrome.tabs.query(query)) {
    const href = tab.url || tab.pendingUrl || ''
    if (!tab.id) continue
    if (/^https:\/\/chatgpt\.com\/auth\//i.test(href) || isEmailVerificationURL(href)) {
      await chrome.tabs.remove(tab.id).catch(() => {})
    }
  }
}

async function closeSignupAndLoginTabs(windowId) {
  const query = Number.isInteger(windowId) ? { windowId } : {}
  for (const tab of await chrome.tabs.query(query)) {
    const href = tab.url || tab.pendingUrl || ''
    if (!tab.id) continue
    if (/^https:\/\/chatgpt\.com\/auth\//i.test(href) || /https:\/\/auth\.openai\.com\/create-account/i.test(href)) {
      await chrome.tabs.remove(tab.id).catch(() => {})
      continue
    }
    if (!isEmailVerificationURL(href)) continue
    try {
      if (await exec(tab.id, 'authSignupState') === 'signup') await chrome.tabs.remove(tab.id).catch(() => {})
    } catch { /* keep a change-email verification tab */ }
  }
}

async function signupTabForEmail(email) {
  for (const tab of await chrome.tabs.query({})) {
    const href = tab.url || tab.pendingUrl || ''
    if (!/^https:\/\/(?:auth\.openai\.com|chatgpt\.com)\//.test(href)) continue
    try {
      if (await exec(tab.id, 'authSignupState') !== 'signup') continue
      if (!email || await exec(tab.id, 'pageMentionsEmail', email)) return true
    } catch { /* keep looking */ }
  }
  return false
}

async function authTabs(includeEmailVerification = false) {
  const tabs = await chrome.tabs.query({})
  return tabs.filter(tab => /^https:\/\/auth\.openai\.com\//.test(tab.url || '')
    && (includeEmailVerification || !isEmailVerificationURL(tab.url || '')))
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
    await requestKeyPouchLogin(auth.id, email)
    return
  }
  const tabs = await chrome.tabs.query({})
  const chat = tabs.find(tab => /^https:\/\/chatgpt\.com\//.test(tab.url || ''))
  if (chat) await requestKeyPouchLogin(chat.id, email)
}

async function submitInboxVerification(chatTab, windowId, mailbox, say) {
  say('verify', '正在接码页读取验证码。')
  if (!mailbox.emailCodeURL) throw new Error('实例没有 Outlook 接码地址。')
  const inboxTab = await openOrReuse(windowId, mailbox.emailCodeURL)
  const code = await pollInboxCode(inboxTab)
  if (!code) throw new Error('接码页在时限内没有出现 6 位验证码。')
  say('verify', '已取得验证码，正在提交。')
  let tabId = (await emailVerificationTab())?.id || chatTab
  const settings = await waitForSettingsResume(20000)
  if (settings?.tabId) tabId = settings.tabId
  await waitLoaded(tabId)
  await waitFor(tabId, 'verificationState', undefined, 20000, value => value === 'code')
  const filled = await exec(tabId, 'submitVerificationCode', code)
  if (filled === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
  if (filled !== 'submitted' && filled !== 'not-filled') throw new Error('未能提交邮箱验证码。')
  if (filled === 'not-filled') throw new Error('验证码未能填入验证框。')
  await closeDisposableTabs(windowId, [tabId], mailbox.emailCodeURL)
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const state = await exec(tabId, 'verificationState').catch(() => '')
    if (state === 'rejected') throw new Error('验证码未被 OpenAI 接受，请检查接码页最新邮件。')
    if (state === 'code' || state === 'email') {
      await sleep(500)
      continue
    }
    let href = ''
    try { href = (await chrome.tabs.get(tabId)).url || '' } catch { href = '' }
    if (isEmailVerificationURL(href) || /^https:\/\/auth\.openai\.com\//.test(href)) {
      await sleep(500)
      continue
    }
    const loggedIn = await exec(tabId, 'loggedInChatGPT').catch(() => false)
    const required = await exec(tabId, 'loginRequired').catch(() => false)
    if (!loggedIn || required) return { tabId, account: null, signedOut: true }
    const account = await exec(tabId, 'accountEmailState', mailbox.outlookEmail).catch(() => null)
    if (account?.matches) return { tabId, account, signedOut: false }
    await sleep(500)
  }
  if (await exec(tabId, 'verificationState').catch(() => '') === 'code') {
    throw new Error('验证码已填入，但验证对话框仍未关闭。')
  }
  throw new Error('提交验证码后，账号邮箱尚未变为 Outlook 邮箱。')
}

async function pollInboxCode(tabId) {
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    try {
      await waitLoaded(tabId, 15000)
      await exec(tabId, 'inboxPrepare').catch(() => {})
      const code = await exec(tabId, 'inboxCode')
      if (code) return code
    } catch { /* keep polling */ }
    await sleep(4000)
    try { await chrome.tabs.reload(tabId) } catch { /* keep polling */ }
  }
  return ''
}
