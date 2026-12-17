import { VaultError } from './vault.js'
import { deviceLimitMessage, loginToChatGPT, verifyAfterChallenge } from './login.js'
import { findOrOpenHelpTab, isHelpCollection } from './help.js'
import { sendDesktopLoginResult } from './receipt.js'
import { desktopGPTLogin, localKey, localVault } from './local.js'

const el = id => document.getElementById(id)
const versionLabel = el('version')
if (versionLabel) versionLabel.textContent = chrome.runtime.getManifest?.()?.version || ''
let reading
let login
let toolbarRequest
let targetTabId
let retryRedirect
let requestUsed = false
let recordRevision = 0

function isRequestPage() {
  const loc = globalThis.location
  if (!loc) return false
  if (loc.hash === '#keypouch-login') return true
  if (typeof loc.search === 'string' && new URLSearchParams(loc.search).has('keypouch-login')) return true
  const href = loc.href
  if (typeof href !== 'string' || href === '') return false
  try {
    const url = new URL(href, 'chrome-extension://fixture/accounts.html')
    return url.searchParams.has('keypouch-login') || url.hash === '#keypouch-login'
  } catch {
    return false
  }
}

function showSection(section, message = '', isError = false) {
  for (const name of ['connect', 'bound', 'login']) el(name).hidden = name !== section
  el('status').textContent = message
  el('status').dataset.tone = isError ? 'error' : ''
}

function reportReadError(error) {
  toolbarRequest = undefined
  showSection('connect', error instanceof VaultError ? error.message : '无法读取 Ant 本机记录，请重新检查。', true)
}

function newRead() {
  reading?.abort()
  reading = new AbortController()
  return reading.signal
}

async function visitHelp(target, signal, account, previous = '') {
  targetTabId = target.tabId
  el('show-gpt').hidden = false
  el('show-gpt').textContent = '查看帮助中心标签页'
  showSection('login', previous + (account ? '正在检查并登录 ChatGPT 帮助中心…' : '正在检查 ChatGPT 帮助中心…'))
  const result = await loginToChatGPT(target.tabId, account, signal, undefined, { helpWindowId: target.windowId })
  if (!signal.aborted) {
    showSection('login', previous + result.message, result.status === 'failed' || result.status === 'mismatch')
  }
  return result.status
}

async function showHelpPicker(target, signal, allowAuth = false) {
  if (signal.aborted) return
  try {
    const [picker, source] = await Promise.all([chrome.tabs.getCurrent(), chrome.tabs.get(target.tabId)])
    if (signal.aborted || picker?.windowId !== target.windowId || picker.incognito !== false ||
      picker.active || picker.id === target.tabId || source.windowId !== target.windowId ||
      source.incognito !== false || !source.active || source.pendingUrl) return
    const url = new URL(source.url)
    const auth = allowAuth && !url.username && !url.password && (url.origin === 'https://auth.openai.com' ||
      url.origin === 'https://help.openai.com' && url.pathname.startsWith('/auth/'))
    if (!isHelpCollection(url.href) && !auth) return
    await chrome.tabs.update(picker.id, { active: true })
  } catch { /* The user can close either tab before feedback is ready. */ }
}

async function connect(fromToolbar = false) {
  if (login || isRequestPage()) return
  const signal = newRead()
  let helpTarget, helpAlreadySignedIn = false
  el('bound-account').replaceChildren()
  showSection(null, '正在读取实例账号…')
  try {
    // The selected collection may already be signed in, even in a profile
    // without a local account. Check it before reading the instance record.
    if (fromToolbar === true && toolbarRequest?.helpPage) {
      const target = toolbarRequest.helpPage
      const picker = await chrome.tabs.getCurrent()
      if (signal.aborted) return
      if (picker?.windowId !== target.windowId || picker.incognito !== false || picker.id === target.tabId) {
        toolbarRequest = undefined
        return showSection(null, '帮助中心标签页已更改，请回到原页重试。', true)
      }
      helpTarget = target
      el('login-email').textContent = ''
      el('choose-again').hidden = true
      el('cancel').hidden = false
      const status = await visitHelp(target, signal)
      if (signal.aborted) return
      el('cancel').hidden = true
      if (status !== 'loginRequired') {
        toolbarRequest = undefined
        if (status !== 'success') return
        helpAlreadySignedIn = true
      }
    }
    const local = await localVault.account()
    if (signal.aborted) return
    if (!local) {
      toolbarRequest = undefined
      showSection('connect', (helpAlreadySignedIn ? '帮助中心已经登录。' : '') +
        '当前实例没有 Ant 本机账号记录，请从 Ant 账号列表打开对应实例后重新检查。', true)
      return
    }
    if (fromToolbar === true && !helpAlreadySignedIn) {
      helpTarget = undefined
      return startLogin(local, localVault)
    }
    el('bound-account').replaceChildren(accountRow(local))
    showSection('bound', helpAlreadySignedIn
      ? '帮助中心已经登录。请点击记录旁的「登录」继续登录 ChatGPT。'
      : '当前实例使用以下 Ant 本机账号。')
  } catch (error) {
    if (!signal.aborted) reportReadError(error)
  } finally {
    if (helpTarget) await showHelpPicker(helpTarget, signal)
  }
}

function accountRow(account) {
  const row = document.createElement('li')
  const button = document.createElement('button')
  button.className = 'account'
  const label = document.createElement('span')
  const email = document.createElement('bdi')
  email.textContent = account.email
  const detail = document.createElement('small')
  detail.textContent = [
    '记录 #' + account.id, account.hasPassword ? '密码' : '未设密码', ...(account.hasTOTP ? ['验证器'] : []),
  ].join(' · ')
  label.append(email, detail)
  const action = document.createElement('span')
  action.className = 'action'
  action.textContent = '登录'
  button.append(label, action)
  button.addEventListener('click', () => startLogin(account, localVault))
  row.append(button)
  const reauthenticate = document.createElement('button')
  reauthenticate.type = 'button'
  reauthenticate.textContent = '在 ChatGPT 官网重新登录'
  reauthenticate.addEventListener('click', event => {
    if (event.isTrusted) void startLogin(account, localVault, undefined, { reauthenticateSameAccount: true })
  })
  row.append(reauthenticate)
  return row
}

// The desktop invokes this only in a fresh, verified extension tab. A reload
// or ordinary toolbar click cannot recover the account for a previous request.
export function startDesktopLogin(entry) {
  if (!isRequestPage() || requestUsed || login) return false
  const { record, vault } = desktopGPTLogin(entry)
  requestUsed = true
  return new Promise(resolve => {
    void startLogin(record, vault, resolve, { desktopRefund: true }).then(() => resolve(false), () => resolve(false))
  })
}

function waitForRedirectRetry(signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(false)
    const button = el('retry-redirect')
    const finish = retry => {
      signal.removeEventListener('abort', stop)
      retryRedirect = undefined
      button.hidden = true
      if (retry) showSection('login', '正在检查原登录标签页…')
      resolve(retry)
    }
    const stop = () => finish(false)
    signal.addEventListener('abort', stop, { once: true })
    retryRedirect = () => finish(true)
    button.hidden = false
    showSection('login', '登录跳转未完成。可以继续自动登录，或查看原标签页手动完成。')
  })
}

function chatgptLoginURL(email) {
  return 'https://chatgpt.com/'
}

async function loginEmailOverride() {
  try {
    const stored = (await chrome.storage.session.get('antRebindLoginEmail')).antRebindLoginEmail
    const email = typeof stored?.email === 'string' ? stored.email.trim() : ''
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email) || Date.now() - stored.at > 120_000) return ''
    return email
  } catch {
    return ''
  }
}

async function clearLoginEmailOverride() {
  try { await chrome.storage.session.remove('antRebindLoginEmail') } catch { /* already used or unavailable */ }
}

async function startLogin(record, vault, onStarted, { reauthenticateSameAccount = false, desktopRefund = false } = {}) {
  if (login) return
  const requested = isRequestPage()
  const click = !requested && !reauthenticateSameAccount && toolbarRequest
  toolbarRequest = undefined
  const helpPage = click?.helpPage
  newRead()
  login = new AbortController()
  const signal = login.signal
  targetTabId = undefined
  const overrideEmail = click?.rebind ? await loginEmailOverride() : ''
  let pickerTabId, completed = false, keepNotice = false
  el('login-email').textContent = overrideEmail || record.email
  el('cancel').hidden = false
  el('choose-again').hidden = true
  el('show-gpt').hidden = true
  el('show-gpt').textContent = '查看 ChatGPT 标签页'
  showSection('login', '正在读取所选记录…')
  try {
    // Windows in one Chromium profile share website sessions. Serialize their
    // explicit login attempts so two accounts cannot race in the same cookie jar.
    await navigator.locks.request('keypouch-gpt-login', { ifAvailable: true }, async lock => {
      if (!lock) {
        showSection('login', '此实例的另一个窗口正在登录 GPT，请在那个窗口继续。')
        onStarted?.('busy')
        return
      }
      // A rebind can need one login under the new address before the site
      // confirms the change. Never claim an attempt for the prior address.
      const sameAddress = !overrideEmail || overrideEmail.toLowerCase() === record.email.toLowerCase()
      const report = !helpPage && sameAddress
      const account = await vault.login(record, signal, report)
      if (overrideEmail) account.email = overrideEmail
      const tab = await chrome.tabs.getCurrent()
      pickerTabId = tab?.id
      if (signal.aborted) return
      if (helpPage) {
        if (tab?.windowId !== helpPage.windowId || tab.incognito !== false) return showSection('login', '请回到原帮助中心标签页重试。', true)
        completed = await visitHelp(helpPage, signal, account) === 'success'
        return
      }
      const create = { url: chatgptLoginURL(account.email), active: false }
      if (Number.isInteger(tab?.windowId)) create.windowId = tab.windowId
      const target = await chrome.tabs.create(create)
      targetTabId = target.id
      if (signal.aborted) return
      el('show-gpt').hidden = false
      showSection('login', '正在后台登录 ChatGPT…')
      onStarted?.(true)
      const result = await loginToChatGPT(target.id, account, signal, undefined, {
        useAccountSwitcher: requested,
        desktopRefund,
        reauthenticateSameAccount,
        onRedirectStalled: waitForRedirectRetry,
      })
      if (signal.aborted) return
      const needsAttention = result.status === 'failed' || result.status === 'mismatch'
      let message = result.message
      let verdict = result.verdict
      let deviceLimit = result.deviceLimit
      if (result.waitForIdentity) {
        showSection('login', message)
        const verification = await verifyAfterChallenge(target.id, account.email, signal)
        if (signal.aborted) return
        if (verification) {
          verdict = 'success'
          deviceLimit = verification === 'deviceLimit'
          message = verification === 'deviceLimit' ? deviceLimitMessage : reauthenticateSameAccount
            ? '已在 ChatGPT 官网重新登录并核对账号邮箱。' : '已确认此实例登录的是所选 ChatGPT 账号。'
        }
      }
      if (verdict && !desktopRefund) {
        if (!sameAddress || account.email.toLowerCase() !== record.email.toLowerCase()) {
          message += ' 登录邮箱与原记录不同，未回填到原记录。'
          keepNotice = true
        } else if (vault === localVault && 'desktopLogin' in account) {
          const saved = await sendDesktopLoginResult(account.desktopLogin, account.attempt, account.email, verdict, signal)
          if (signal.aborted) return
          if (!saved) {
            message += ' 本机未确认保存登录结果，请核对实例与账号绑定后重试。'
            keepNotice = true
          } else if (verdict === 'totp_rejected') {
            message += ' 本机已标记 2FA 验证失败。'
          } else if (!saved.supported) {
            message += ' 本机已保存登录结果，后台同步尚未确认支持此项，请检查 Ant 同步状态。'
            keepNotice = true
          } else {
            message += ' 本机已保存登录结果，Ant 将在后台同步。'
          }
        }
      }
      completed = verdict === 'success' || result.status === 'success'
      if (completed && !requested) await clearLoginEmailOverride()
      if (completed && click === true && !overrideEmail && !deviceLimit && !signal.aborted) {
        completed = false
        try {
          const help = await findOrOpenHelpTab(tab.windowId)
          if (signal.aborted) return
          completed = await visitHelp({ tabId: help.id, windowId: tab.windowId }, signal, account, message) === 'success'
        } catch {
          if (!signal.aborted) showSection('login', message + ' 无法打开帮助中心，请在帮助页点击「登录 GPT」重试。', true)
        }
        return
      }
      showSection('login', message, needsAttention)
    })
  } catch (error) {
    if (!signal.aborted) {
      if (error instanceof VaultError && isRequestPage()) showSection('login', error.message, true)
      else if (error instanceof VaultError) reportReadError(error)
      else showSection('login', '无法完成登录。请检查实例中的 ChatGPT 标签页后重试。', true)
    }
  } finally {
    login = undefined
    el('cancel').hidden = true
    el('choose-again').hidden = isRequestPage()
    if (helpPage && !completed) await showHelpPicker(helpPage, signal, true)
  }
  if (completed && !keepNotice && !signal.aborted && Number.isInteger(pickerTabId)) {
    await chrome.tabs.remove(pickerTabId).catch(() => {})
  }
}

async function ownedPasswordTab(target, passwordOnly) {
  const [picker, tab] = await Promise.all([chrome.tabs.getCurrent(), chrome.tabs.get(target.tabId)])
  if (!picker || !tab || picker.windowId !== target.windowId || tab.windowId !== target.windowId ||
      picker.incognito !== false || tab.incognito !== false || picker.id === tab.id) return null
  const address = new URL(tab.pendingUrl || tab.url)
  if (address.origin !== 'https://auth.openai.com' || address.username || address.password) return null
  if (passwordOnly && (tab.pendingUrl || address.pathname !== '/log-in/password')) return null
  return picker
}

// Only this extension's one-use toolbar permit can select an existing password document.
async function startPasswordPageLogin(target) {
  if (isRequestPage() || login) return
  newRead()
  const controller = new AbortController()
  login = controller
  const signal = controller.signal
  const changed = 'OpenAI 密码页或本实例账号已更改，请在原页继续。'
  let pickerId
  const moved = tabId => {
    if (tabId !== target.tabId && tabId !== pickerId) return
    controller.abort()
    showSection('login', changed)
  }
  chrome.tabs.onDetached.addListener(moved)
  chrome.tabs.onRemoved.addListener(moved)
  el('login-email').textContent = target.record?.email || ''
  el('cancel').hidden = false
  el('choose-again').hidden = true
  el('show-gpt').hidden = true
  showSection('login', '正在核对原 OpenAI 密码页…')
  try {
    const picker = await ownedPasswordTab(target, true)
    if (signal.aborted) return
    if (!picker || !target.documentId) return showSection('login', changed)
    pickerId = picker.id
    if (!target.record) return showSection('login', '当前实例的 Ant 本机记录中没有 GPT 密码，请在 OpenAI 页面继续。')
    await navigator.locks.request('keypouch-gpt-login', { ifAvailable: true }, async lock => {
      if (!lock) return showSection('login', '此实例正在进行另一次 GPT 登录，请在原页继续。')
      if (signal.aborted) return
      const account = await localVault.passwordLogin(target.record, signal)
      if (signal.aborted) return
      const outcome = await loginToChatGPT(target.tabId, account, signal, undefined, { passwordPageDocumentId: target.documentId })
      if (!signal.aborted) showSection('login', outcome.message, outcome.status === 'mismatch' || outcome.status === 'failed')
    })
  } catch {
    if (!signal.aborted) showSection('login', changed)
  } finally {
    chrome.tabs.onDetached.removeListener(moved)
    chrome.tabs.onRemoved.removeListener(moved)
    el('cancel').hidden = true
    try {
      const picker = await ownedPasswordTab(target, false)
      if (picker?.active) await chrome.tabs.update(target.tabId, { active: true })
    } catch { /* The user can close or move the original tab while logging in. */ }
    login = undefined
  }
}

el('refresh').addEventListener('click', () => connect())
el('choose-again').addEventListener('click', () => connect())
el('cancel').addEventListener('click', () => {
  login?.abort()
  reading?.abort()
  toolbarRequest = undefined
  el('cancel').hidden = true
  showSection('login', '已停止自动填写。')
})
el('retry-redirect').addEventListener('click', () => retryRedirect?.())
el('show-gpt').addEventListener('click', async () => {
  try { await chrome.tabs.update(targetTabId, { active: true }) }
  catch {
    el('show-gpt').hidden = true
    el('status').textContent = '登录标签页已关闭。'
  }
})
window.addEventListener('pagehide', () => { newRead(); login?.abort() })
async function handleToolbarClick(expectedTabId) {
  try {
    if (expectedTabId !== undefined && (await chrome.tabs.getCurrent())?.id !== expectedTabId) return
    const revision = recordRevision
    const clicked = await chrome.runtime.sendMessage({ type: 'take-toolbar-click' })
    if (login) return
    if (clicked) toolbarRequest = clicked
    if (clicked?.passwordPage) {
      toolbarRequest = undefined
      const target = clicked.passwordPage
      return await startPasswordPageLogin(revision === recordRevision ? target : { tabId: target.tabId, windowId: target.windowId })
    }
    if (clicked || expectedTabId === undefined) await connect(!!clicked)
  } catch {
    if (expectedTabId === undefined) await connect()
  }
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!isRequestPage() && message?.type === 'toolbar-click' && sender.id === chrome.runtime.id && !sender.tab) {
    void handleToolbarClick(message.tabId)
  }
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (isRequestPage() || area !== 'session' || !Object.hasOwn(changes, localKey)) return
  recordRevision++
  toolbarRequest = undefined
  if (login) {
    login.abort()
    showSection('login', '实例凭据已变更，请重新点击「登录 GPT」。')
  } else {
    void connect()
  }
})
if (isRequestPage()) showSection(null, '请从 Ant 本机账号记录发起登录。')
else void handleToolbarClick()
