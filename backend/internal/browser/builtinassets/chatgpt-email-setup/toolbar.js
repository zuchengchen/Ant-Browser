import { readChatGPTEmailSetup, setupStatusKey } from './stage.js'
import { steps } from './run.js'

const panelPage = 'panel.html'
const runnerPage = 'runner.html'
const readyType = 'chatgpt-email-setup-ready'
const claimClickType = 'chatgpt-email-setup-claim-click'
const statusType = 'chatgpt-email-setup-status'
const focusType = 'chatgpt-email-setup-focus'
const requestStartType = 'chatgpt-email-setup-request-start'

export async function waitForChatGPTEmailSetupWorker() {
  if (window !== window.top || location.href !== chrome.runtime.getURL('handoff.html')) return false
  for (let attempt = 0; attempt < 3; attempt++) {
    let timer
    try {
      const reply = await Promise.race([
        chrome.runtime.sendMessage({ type: readyType }),
        new Promise(resolve => { timer = setTimeout(resolve, 600, false) }),
      ])
      if (reply === true) return true
    } catch { /* worker starting */ } finally { clearTimeout(timer) }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

export function registerChatGPTEmailSetupWorker(api) {
  const panelURL = api.runtime.getURL(panelPage)
  const runnerURL = api.runtime.getURL(runnerPage)
  const toolbarClicks = new Map()
  const startType = 'chatgpt-email-setup-start'
  const runnerReadyType = 'chatgpt-email-setup-runner-ready'
  function senderPage(sender) {
    return sender.url?.split('#')[0]
  }
  async function resolveWindowId(windowId) {
    if (Number.isInteger(windowId) && windowId >= 0) return windowId
    const windows = await api.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])
    return windows.find(item => item && !item.incognito)?.id
  }
  function isRunnerTab(tab) {
    const url = tab?.url || tab?.pendingUrl || ''
    return url === runnerURL || url.startsWith(runnerURL)
  }
  async function parkRunnerTab(tab) {
    if (!tab?.id || !isRunnerTab(tab) || !Number.isInteger(tab.windowId) || tab.windowId < 0) return
    const win = await api.windows.get(tab.windowId).catch(() => null)
    if (!win || win.type === 'popup' || win.type === 'panel') {
      if (win?.focused) await api.windows.update(win.id, { focused: false }).catch(() => {})
      return
    }
    await api.windows.create({
      tabId: tab.id,
      type: 'popup',
      focused: false,
      width: 320,
      height: 180,
      state: 'minimized',
    }).catch(() => {})
  }
  async function parkRunnerAwayFromInstance() {
    const tabs = await api.tabs.query({}).catch(() => [])
    for (const tab of tabs) await parkRunnerTab(tab)
  }
  api.tabs.onCreated.addListener(tab => { void parkRunnerTab(tab) })
  api.tabs.onUpdated.addListener((_tabId, change, tab) => {
    if (isRunnerTab({ url: change.url, pendingUrl: tab?.pendingUrl, ...tab })) void parkRunnerTab(tab)
  })
  void parkRunnerAwayFromInstance()
  async function hasOffscreenDocument() {
    if (!api.runtime.getContexts) return false
    const list = await api.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => [])
    return list.length > 0
  }
  async function ensureOffscreen() {
    if (await hasOffscreenDocument()) {
      await parkRunnerAwayFromInstance()
      return
    }
    try {
      await api.offscreen.createDocument({
        url: runnerPage,
        reasons: ['DOM_SCRAPING'],
        justification: '后台执行 GPT 邮箱登录，不打开可见标签页。',
      })
    } catch (error) {
      const text = String(error?.message || error)
      if (!/already exists|Only a single offscreen/i.test(text)) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 250))
    if (await hasOffscreenDocument()) {
      await parkRunnerAwayFromInstance()
      return
    }
    const existing = (await api.tabs.query({})).find(isRunnerTab)
    if (existing?.id) {
      await parkRunnerTab(existing)
      return
    }
    await api.windows.create({
      url: runnerURL,
      type: 'popup',
      focused: false,
      width: 320,
      height: 180,
      state: 'minimized',
    })
  }
  async function dispatchStart(message) {
    const windowId = await resolveWindowId(message.windowId)
    await ensureOffscreen()
    await parkRunnerAwayFromInstance()
    const deadline = Date.now() + 8000
    let lastError
    while (Date.now() < deadline) {
      try {
        const reply = await api.runtime.sendMessage({
          type: startType,
          email: message.email,
          windowId,
          sourceTabId: message.sourceTabId,
        })
        if (reply) return true
      } catch (error) {
        lastError = error
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    if (lastError) throw lastError
    return false
  }
  async function openPanel(tab) {
    const windowId = tab?.windowId
    if (!Number.isInteger(windowId) || windowId < 0) return
    const record = await readChatGPTEmailSetup(api.storage.session)
    let url = panelURL
    toolbarClicks.delete(windowId)
    if (record) {
      const token = crypto.randomUUID()
      toolbarClicks.set(windowId, { token, email: record.email, tabId: tab.id, expires: Date.now() + 10_000 })
      url += '#run=' + token
    }
    const existing = (await api.tabs.query({ windowId, url: panelURL + '*' }))[0]
      || (await api.tabs.query({ windowId })).find(item => (item.url || '').startsWith(panelURL))
    if (existing?.id) {
      await api.tabs.update(existing.id, { url, active: false })
      return
    }
    await api.tabs.create({ windowId, url, active: false })
  }
  const version = api.runtime.getManifest?.()?.version
  if (version) api.action.setTitle?.({ title: `GPT 邮箱登录 ${version}` })
  api.action.onClicked.addListener(tab => {
    if (tab?.incognito !== false) return
    void openPanel(tab)
  })
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type === readyType) {
      if (sender.id !== api.runtime.id || sender.url !== api.runtime.getURL('handoff.html') || sender.frameId !== 0) return
      reply(true)
      return
    }
    if (message?.type === claimClickType) {
      const windowId = sender.tab?.windowId
      const click = toolbarClicks.get(windowId)
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || senderPage(sender) !== panelURL
          || !click || message.token !== click.token) return
      toolbarClicks.delete(windowId)
      reply(Date.now() <= click.expires ? { email: click.email, tabId: click.tabId } : '')
      return
    }
    if (message?.type === runnerReadyType) {
      if (sender.id && sender.id !== api.runtime.id) return
      reply(true)
      return
    }
    if (message?.type === requestStartType) {
      if (sender.id && sender.id !== api.runtime.id) return
      dispatchStart(message).then(ok => reply(ok), () => reply(false))
      return true
    }
    if (message?.type === focusType) {
      if (sender.id !== api.runtime.id || senderPage(sender) !== panelURL) return
      api.tabs.query({ windowId: sender.tab?.windowId }).then(tabs => {
        const chat = tabs.find(item => /^https:\/\/chatgpt\.com\//.test(item.url || ''))
        if (chat) return api.tabs.update(chat.id, { active: true })
      }).finally(() => reply(true))
      return true
    }
    if (message?.type === statusType) {
      const page = senderPage(sender)
      if (sender.id !== api.runtime.id || (page !== panelURL && page !== runnerURL)) return
      void api.storage.session.set({
        [setupStatusKey]: { email: message.email || message.record?.email, status: message.status, steps, at: Date.now() },
      }).then(() => reply(true), () => reply(false))
      return true
    }
  })
}
