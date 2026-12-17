import { getVaultAccount, getVaultSession, listVaultAccounts, normalizeVaultSite, VAULT_PAGE_SIZE, VaultError } from './vault.js'
import { deviceLimitMessage, loginToChatGPT, verifyAfterChallenge } from './login.js'
import { findOrOpenHelpTab } from './help.js'
import { sendDesktopLoginResult, sendLoginResult } from './receipt.js'
import { openPairedVault } from './paired.js'
import { desktopGPTLogin, localKey, localVault, requestedGPTLogin } from './local.js'

const el = id => document.getElementById(id)
const search = el('query')
const versionLabel = el('version')
if (versionLabel) versionLabel.textContent = chrome.runtime.getManifest?.()?.version || ''
let site = ''
let offset = 0
let searchTimer
let reading
let login
let toolbarRequest
let targetTabId
let retryRedirect
let useWebSession = false
let pairingVault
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
  for (const name of ['connect', 'pairing', 'bound', 'picker', 'login']) el(name).hidden = name !== section
  el('web-session').hidden = useWebSession || !['pairing', 'bound'].includes(section)
  el('instance-auth').hidden = !useWebSession || !['connect', 'picker'].includes(section)
  el('status').textContent = message
  el('status').dataset.tone = isError ? 'error' : ''
}

function connectionMessage(message, action = 'refresh', isError = false) {
  showSection('connect', message, isError)
  el('grant').hidden = action !== 'grant'
  el('open-vault').hidden = action !== 'open-vault'
  el('refresh').hidden = action === 'grant'
  el('web-session').hidden = useWebSession || !site || action === 'grant'
}

function reportReadError(error) {
  if (error instanceof VaultError) {
    const needsSignIn = ['unauthorized', 'password_change_required', 'forbidden'].includes(error.code)
    connectionMessage(error.message, useWebSession && needsSignIn ? 'open-vault' : 'refresh', !needsSignIn)
  } else {
    connectionMessage('读取 KeyPouch 失败，请重新检查站点设置。', 'refresh', true)
  }
}

async function configuredSite(signal) {
  const response = await fetch(chrome.runtime.getURL('site.json'), { cache: 'no-store', signal })
  if (!response.ok) throw new Error()
  const config = await response.json()
  return config.site ? normalizeVaultSite(config.site) : ''
}

function sitePermission() {
  const url = new URL(site)
  return { origins: [url.protocol + '//' + url.hostname + '/*'] }
}

function newRead() {
  clearTimeout(searchTimer)
  reading?.abort()
  reading = new AbortController()
  return reading.signal
}

async function visitHelp(target, signal, account, getCurrentCode, previous = '') {
  targetTabId = target.tabId
  el('show-gpt').hidden = false
  el('show-gpt').textContent = '查看帮助中心标签页'
  showSection('login', previous + (account ? '正在检查并登录 ChatGPT 帮助中心…' : '正在检查 ChatGPT 帮助中心…'))
  const result = await loginToChatGPT(target.tabId, account, signal, getCurrentCode, { helpWindowId: target.windowId })
  if (!signal.aborted) {
    showSection('login', previous + result.message, result.status === 'failed' || result.status === 'mismatch')
  }
  return result.status
}

async function connect(fromToolbar = false) {
  if (login || isRequestPage()) return
  const signal = newRead()
  el('accounts').replaceChildren()
  el('bound-account').replaceChildren()
  pairingVault = undefined
  el('pair-code').value = ''
  el('pair-fingerprint').textContent = ''
  el('replace-key').open = false
  showSection(null, '正在读取实例账号…')
  try {
    // The selected collection may already be signed in, even in a profile
    // without a synced account. Check it before contacting the vault.
    if (fromToolbar === true && toolbarRequest?.helpPage) {
      const target = toolbarRequest.helpPage
      const picker = await chrome.tabs.getCurrent()
      if (signal.aborted) return
      if (picker?.windowId !== target.windowId || picker.incognito !== false || picker.id === target.tabId) {
        toolbarRequest = undefined
        return showSection(null, '帮助中心标签页已更改，请回到原页重试。', true)
      }
      el('login-email').textContent = ''
      el('choose-again').hidden = true
      el('cancel').hidden = false
      const status = await visitHelp(target, signal)
      if (signal.aborted) return
      el('cancel').hidden = true
      if (status !== 'loginRequired') {
        toolbarRequest = undefined
        if (status === 'success') await chrome.tabs.remove(picker.id).catch(() => {})
        return
      }
    }
    const local = await localVault.account()
    if (signal.aborted) return
    if (local) {
      el('site').textContent = local.site
      el('site-line').hidden = false
      if (fromToolbar === true) return startLogin(local, localVault)
      el('bound-account').replaceChildren(accountRow(local, localVault))
      showSection('bound', '此账号的登录凭据已同步到本实例。')
      el('web-session').hidden = true
      return
    }
    const configured = await configuredSite(signal)
    if (signal.aborted) return
    if (configured !== site) {
      search.value = ''
      useWebSession = false
    }
    site = configured
    el('site').textContent = site
    el('site-line').hidden = !site
    if (!site) {
      connectionMessage('请在 Ant 的「系统设置 → 基础设置」保存 KeyPouch 站点地址，再回来重新检查。')
      return
    }
    const granted = await chrome.permissions.contains(sitePermission())
    if (signal.aborted) return
    if (!granted) {
      connectionMessage('允许插件连接此站点后，即可绑定这个实例的 GPT 账号。', 'grant')
      return
    }
    if (!useWebSession) {
      const vault = await openPairedVault(site)
      if (signal.aborted) return
      const record = await vault.account(signal)
      if (signal.aborted) return
      if (!record) {
        pairingVault = vault
        el('pair-code').value = vault.code
        el('pair-fingerprint').textContent = '指纹 ' + vault.id.slice(0, 12)
        showSection('pairing')
        return
      }
      el('bound-account').replaceChildren(accountRow(record, vault))
      showSection('bound', '已授权此实例登录以下账号。')
      return
    }
    const signedIn = await getVaultSession(site, signal)
    if (signal.aborted) return
    if (!signedIn) {
      connectionMessage('请在此实例登录 KeyPouch，然后返回本页选择账号。', 'open-vault')
      return
    }
    showSection('picker')
    await list(0)
  } catch (error) {
    if (!signal.aborted) reportReadError(error)
  }
}

function accountRow(account, vault) {
  const row = document.createElement('li')
  const button = document.createElement('button')
  button.className = 'account'
  const label = document.createElement('span')
  const email = document.createElement('bdi')
  email.textContent = account.email
  const detail = document.createElement('small')
  detail.textContent = [
    '记录 #' + account.id, account.hasPassword ? '密码' : '未设密码', ...(account.hasTOTP ? ['验证器'] : []),
    ...(vault?.id ? ['实例 ' + vault.id.slice(0, 12)] : []),
  ].join(' · ')
  label.append(email, detail)
  const action = document.createElement('span')
  action.className = 'action'
  action.textContent = '登录'
  button.append(label, action)
  button.addEventListener('click', () => startLogin(account, vault))
  row.append(button)
  if (vault === localVault) {
    const reauthenticate = document.createElement('button')
    reauthenticate.type = 'button'
    reauthenticate.textContent = '在 ChatGPT 官网重新登录'
    reauthenticate.addEventListener('click', event => {
      if (event.isTrusted) void startLogin(account, localVault, undefined, { reauthenticateSameAccount: true })
    })
    row.append(reauthenticate)
  }
  return row
}

async function list(start) {
  const signal = newRead()
  offset = start
  el('accounts').replaceChildren()
  el('pages').hidden = true
  el('list-status').textContent = '正在查找账号…'
  try {
    if (await configuredSite(signal) !== site) return connect()
    if (signal.aborted) return
    const { items, total } = await listVaultAccounts(site, search.value, start, signal)
    if (signal.aborted) return
    if (start >= total && start > 0) return list(Math.max(0, Math.ceil(total / VAULT_PAGE_SIZE) - 1) * VAULT_PAGE_SIZE)
    el('list-status').textContent = items.length ? '' : total ? '本页没有可登录的邮箱记录。' : '没有找到匹配的账号。'
    el('accounts').replaceChildren(...items.map(account => accountRow(account)))
    el('pages').hidden = total <= VAULT_PAGE_SIZE
    el('previous').disabled = !start
    el('next').disabled = start + VAULT_PAGE_SIZE >= total
    el('page-number').textContent = '第 ' + (Math.floor(start / VAULT_PAGE_SIZE) + 1) + ' / ' + Math.ceil(total / VAULT_PAGE_SIZE) + ' 页'
  } catch (error) {
    if (!signal.aborted) reportReadError(error)
  }
}

// The desktop invokes this only in a fresh, verified extension tab. A reload
// or ordinary toolbar click cannot recover the account for a previous request.
export function startRequestedLogin(ticket, entry) {
  return startOneTimeLogin(() => requestedGPTLogin(ticket, entry))
}

export function startDesktopLogin(entry) {
  return startOneTimeLogin(() => desktopGPTLogin(entry), { desktopRefund: true })
}

function startOneTimeLogin(prepare, options) {
  if (!isRequestPage() || requestUsed || login) return false
  const { record, vault } = prepare()
  requestUsed = true
  el('site').textContent = record.site
  el('site-line').hidden = false
  return new Promise(resolve => {
    void startLogin(record, vault, resolve, options).then(() => resolve(false), () => resolve(false))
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
  const local = requested || vault === localVault
  newRead()
  login = new AbortController()
  const signal = login.signal
  targetTabId = undefined
  const overrideEmail = click?.rebind ? await loginEmailOverride() : ''
  let pickerTabId, completed = false, keepNotice = false
  el('login-email').textContent = overrideEmail || record.email
  el('cancel').hidden = false
  el('choose-again').hidden = true
  el('choose-again').textContent = local ? '返回实例账号' : (vault ? '返回已授权账号' : '返回账号列表')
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
      if (!local && await configuredSite(signal) !== site) {
        connectionMessage('KeyPouch 站点已变更，请重新连接并选择账号。')
        return
      }
      // A rebind can need one login under the new address before the site
      // confirms the change. Never claim an attempt for the prior address.
      const sameAddress = !overrideEmail || overrideEmail.toLowerCase() === record.email.toLowerCase()
      const report = !helpPage && sameAddress
      const account = vault ? await vault.login(record, signal, report) : await getVaultAccount(site, record.id, record.email, signal, report)
      if (overrideEmail) account.email = overrideEmail
      if (!local && await configuredSite(signal) !== site) {
        connectionMessage('KeyPouch 站点已变更，请重新连接并选择账号。')
        return
      }
      const tab = await chrome.tabs.getCurrent()
      pickerTabId = tab?.id
      if (signal.aborted) return
      const getCurrentCode = vault?.totp && record.hasTOTP ? async codeSignal => {
        if (await configuredSite(codeSignal) !== site) throw new VaultError('grant_required')
        const { code, expires } = await vault.totp(record, codeSignal)
        if (await configuredSite(codeSignal) !== site) throw new VaultError('grant_required')
        return { value: code, expires }
      } : undefined
      if (helpPage) {
        if (tab?.windowId !== helpPage.windowId || tab.incognito !== false) return showSection('login', '请回到原帮助中心标签页重试。', true)
        completed = await visitHelp(helpPage, signal, account, getCurrentCode) === 'success'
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
      const result = await loginToChatGPT(target.id, account, signal, getCurrentCode, {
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
          } else if (!saved.supported) {
            message += ' 本机已保存登录结果，KeyPouch 尚未确认支持安全回填，请联网同步并检查服务器版本。'
            keepNotice = true
          } else {
            message += ' 本机已保存登录结果，等待 KeyPouch 同步。'
          }
        } else if (account.attempt) {
          const reported = await sendLoginResult(local ? record.site : site, account.attempt, account.email, verdict, signal)
          if (signal.aborted) return
          message += reported ? ' 已回填到 KeyPouch。' : ' 本次结果未能回填到 KeyPouch。'
          keepNotice = !reported
        }
      }
      completed = verdict === 'success' || result.status === 'success'
      if (completed && !requested) await clearLoginEmailOverride()
      if (completed && click === true && !overrideEmail && !deviceLimit && !signal.aborted) {
        completed = false
        try {
          const help = await findOrOpenHelpTab(tab.windowId)
          if (signal.aborted) return
          completed = await visitHelp({ tabId: help.id, windowId: tab.windowId }, signal, account, getCurrentCode, message) === 'success'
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
    if (!target.record) return showSection('login', '本实例没有已同步的 GPT 密码，请在 OpenAI 页面继续。')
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

el('grant').addEventListener('click', async () => {
  try {
    if (await chrome.permissions.request(sitePermission())) await connect()
    else connectionMessage('需要此站点的访问权限才能读取你选中的账号。', 'grant')
  } catch {
    connectionMessage('无法取得站点权限，请在 Chromium 的扩展管理中检查「登录 GPT」的站点访问权限。', 'grant', true)
  }
})
el('open-vault').addEventListener('click', async () => {
  try {
    if (await configuredSite() !== site) return connect()
    const tab = await chrome.tabs.getCurrent()
    await chrome.tabs.create({ windowId: tab.windowId, url: site })
  } catch {
    connectionMessage('无法打开 KeyPouch，请重新检查站点设置。', 'refresh', true)
  }
})
el('refresh').addEventListener('click', connect)
el('check-pair').addEventListener('click', connect)
el('copy-code').addEventListener('click', async () => {
  const input = el('pair-code')
  if (!input.value) return
  try {
    await navigator.clipboard.writeText(input.value)
    el('status').textContent = '授权码已复制。'
  } catch {
    input.select()
    el('status').textContent = '授权码已选中，请手动复制。'
  }
})
el('replace-code').addEventListener('click', async () => {
  const vault = pairingVault
  if (!vault || el('pairing').hidden) return
  el('replace-code').disabled = true
  try {
    if (await configuredSite() !== site) return connect()
    await vault.replaceKey()
    if (pairingVault === vault) await connect()
  } catch (error) {
    if (pairingVault === vault) reportReadError(error)
  } finally {
    el('replace-code').disabled = false
  }
})
el('web-session').addEventListener('click', () => { useWebSession = true; void connect() })
el('instance-auth').addEventListener('click', () => { useWebSession = false; void connect() })
el('choose-again').addEventListener('click', connect)
el('previous').addEventListener('click', () => list(Math.max(0, offset - VAULT_PAGE_SIZE)))
el('next').addEventListener('click', () => list(offset + VAULT_PAGE_SIZE))
el('search-form').addEventListener('submit', event => { event.preventDefault(); void list(0) })
search.addEventListener('input', () => {
  newRead()
  el('accounts').replaceChildren()
  el('pages').hidden = true
  el('list-status').textContent = '正在查找账号…'
  searchTimer = setTimeout(() => list(0), 200)
})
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
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (!el('pairing').hidden || (!el('connect').hidden && !el('open-vault').hidden))) void connect()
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
if (isRequestPage()) showSection(null, '请从 KeyPouch 发起登录请求。')
else void handleToolbarClick()
