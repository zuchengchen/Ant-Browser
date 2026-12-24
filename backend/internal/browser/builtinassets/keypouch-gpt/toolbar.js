import { helpURL, isHelpCollection } from './help.js'
import { localKey, localVault } from './local.js'

const pickerURL = chrome.runtime.getURL('accounts.html')
const progressMenu = 'keypouch-gpt-view-progress'
const helpMenu = 'keypouch-gpt-login-help'
const passwordURL = 'https://auth.openai.com/log-in/password'
const loginOrigins = new Set(['https://chatgpt.com', 'https://auth.openai.com'])
const opening = new Set()
const clicks = new Map()
let recordRevision = 0
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && Object.hasOwn(changes, localKey)) recordRevision++
})

// Schedule input pauses outside the hidden login document's timer budget.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'keypouch-login-delay' || sender.id !== chrome.runtime.id ||
      !loginOrigins.has(sender.origin) || sender.frameId !== 0 || !sender.tab ||
      !Number.isInteger(message.delay) || message.delay < 0 || message.delay > 500) return
  setTimeout(() => reply(true), message.delay)
  return true
})

// A toolbar click authorizes one tab once. Restoring the accounts tab only
// shows the account.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'take-toolbar-click' || sender.id !== chrome.runtime.id ||
      (sender.url !== pickerURL && sender.url !== pickerURL + '#rebind') || sender.frameId !== 0 || !sender.tab) return
  const permit = clicks.get(sender.tab.id)
  clicks.delete(sender.tab.id)
  if (!permit || permit.deadline < Date.now() || permit.windowId !== sender.tab.windowId) return reply(false)
  if ((permit.rebindEmail !== undefined) !== (sender.url === pickerURL + '#rebind')) return reply(false)
  permit.claimed = true
  if (permit.rebindEmail !== undefined) return reply({ rebind: true, email: permit.rebindEmail })
  if (permit.helpPage) return reply({ helpPage: permit.helpPage })
  const target = permit.passwordPage
  if (!target) return reply(true)
  reply({ passwordPage: permit.revision === recordRevision ? target : { tabId: target.tabId, windowId: permit.windowId } })
})
chrome.tabs.onRemoved.addListener(tabId => clicks.delete(tabId))

const rebindLoginType = 'chatgpt-rebind-login'

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== rebindLoginType || sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab) return
  if (!loginOrigins.has(sender.origin)) return
  const email = typeof message.email === 'string' ? message.email.trim() : ''
  if (email.length > 254 || email && !/^[^\s@]+@[^\s@]+$/.test(email)) return reply(false)
  void showPicker(sender.tab, { rebindEmail: email }).then(reply, () => reply(false))
  return true
})

function isPasswordPage(raw) {
  try {
    const url = new URL(raw)
    return !url.username && !url.password && url.origin + url.pathname === passwordURL
  } catch { return false }
}

async function capturePasswordPage(tab) {
  if (!isPasswordPage(tab.url) && !isPasswordPage(tab.pendingUrl)) return null
  // Keep a password-page click distinct from a general login even if its document or record disappears.
  const target = { tabId: tab.id, windowId: tab.windowId }
  if (!Number.isInteger(tab.id) || !tab.active || tab.incognito !== false || tab.pendingUrl) return target
  try {
    const [doc] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', injectImmediately: true,
      func: expected => {
        const url = new URL(location.href)
        return window === window.top && !url.username && !url.password && url.origin + url.pathname === expected
      }, args: [passwordURL],
    })
    if (doc?.result !== true || doc.frameId !== 0 || !doc.documentId) return target
    const record = await localVault.passwordRecord()
    const current = await chrome.tabs.get(tab.id)
    if (!current.active || current.windowId !== tab.windowId || current.incognito !== false || current.pendingUrl || current.url !== tab.url) return target
    return { ...target, documentId: doc.documentId, record }
  } catch { return target }
}

chrome.action.onClicked.addListener(tab => showPicker(tab).catch(() => {}))

async function openProgress(tab) {
  if (!Number.isInteger(tab?.windowId) || tab.incognito !== false) return
  const { windowId } = tab
  const candidates = await chrome.tabs.query({ windowId })
  const picker = candidates.filter(item => item.windowId === windowId && item.incognito === false && (item.pendingUrl || item.url) === pickerURL)
    .sort((a, b) => b.id - a.id)[0]
  if (picker) await chrome.tabs.update(picker.id, { active: true })
  else await chrome.tabs.create({ windowId, url: pickerURL, active: true })
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: progressMenu, title: '查看登录 GPT 进度', contexts: ['action'] })
  chrome.contextMenus.create({
    id: helpMenu, title: '登录 ChatGPT 帮助中心', contexts: ['action'],
    documentUrlPatterns: [helpURL + '*'],
  })
})
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === progressMenu) return openProgress(tab).catch(() => {})
  if (info.menuItemId === helpMenu) return showPicker(tab, { help: true }).catch(() => {})
})

async function showPicker(tab, { rebindEmail, help = false } = {}) {
  const rebind = rebindEmail !== undefined
  const windowId = tab?.windowId
  if (!Number.isInteger(windowId) || tab.incognito !== false || opening.has(windowId)) return false
  if (help && (!Number.isInteger(tab.id) || !tab.active || tab.pendingUrl || !isHelpCollection(tab.url))) return false
  opening.add(windowId)
  try {
    const permit = { windowId, deadline: Date.now() + 30_000, revision: recordRevision }
    if (rebind) permit.rebindEmail = rebindEmail
    else if (help) permit.helpPage = { tabId: tab.id, windowId }
    else permit.passwordPage = await capturePasswordPage(tab)
    const contexts = rebind ? [] : await chrome.runtime.getContexts?.({ contextTypes: ['TAB'], windowIds: [windowId], documentUrls: [pickerURL] })
    if (contexts?.length) {
      const tabId = contexts[0].tabId
      try {
        clicks.set(tabId, permit)
        // An already open picker consumes the click immediately. A picker
        // still starting up will request it in its initial page load.
        await chrome.runtime.sendMessage({ type: 'toolbar-click', tabId })
        return true
      } catch {
        if (permit.claimed) return true
        clicks.delete(tabId)
        // The picker can close between enumeration and delivery.
      }
    }
    const picker = await chrome.tabs.create({ windowId, url: 'about:blank', active: false,
      ...(rebind ? { openerTabId: tab.id } : {}) })
    clicks.set(picker.id, permit)
    try {
      await chrome.tabs.update(picker.id, { url: rebind ? pickerURL + '#rebind' : pickerURL })
      return true
    } catch {
      clicks.delete(picker.id)
      return false
    }
  } finally {
    opening.delete(windowId)
  }
}
