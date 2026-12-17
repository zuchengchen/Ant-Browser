import { readChatGPTEmailSetup, setupStatusKey, stageChatGPTEmailSetup } from './stage.js'
import { fetchLocalChatGPTEmailSetup } from './sync.js'

const panelPage = 'panel.html'
const readyType = 'chatgpt-email-setup-ready'
const claimClickType = 'chatgpt-email-setup-claim-click'
const focusType = 'chatgpt-email-setup-focus'
const requestStartType = 'chatgpt-email-setup-request-start'

export async function focusChatGPTTab(api, windowId, tabId) {
  if (!Number.isInteger(windowId) || !Number.isInteger(tabId)) return false
  const tab = await api.tabs.get(tabId).catch(() => null)
  if (!tab || tab.windowId !== windowId || tab.incognito !== false) return false
  const address = tab.pendingUrl || tab.url || ''
  if (!/^https:\/\/(?:chatgpt\.com|auth\.openai\.com)\//i.test(address)) return false
  await api.tabs.update(tab.id, { active: true })
  return true
}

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
  const toolbarClicks = new Map()
  function senderPage(sender) {
    return sender.url?.split('#')[0]
  }
  async function openPanel(tab) {
    const windowId = tab?.windowId
    if (!Number.isInteger(windowId) || windowId < 0) return
    let record = await readChatGPTEmailSetup()
    if (!record) {
      record = await fetchLocalChatGPTEmailSetup()
      if (record) await stageChatGPTEmailSetup(record)
    }
    let url = panelURL
    toolbarClicks.delete(windowId)
    if (record) {
      const token = crypto.randomUUID()
      toolbarClicks.set(windowId, { token, email: record.email, expires: Date.now() + 10_000 })
      url += '#run=' + token
    }
    const existing = (await api.tabs.query({ windowId, url: panelURL + '*' }))[0]
      || (await api.tabs.query({ windowId })).find(item => (item.url || '').startsWith(panelURL))
    if (existing?.id) {
      await api.tabs.update(existing.id, { url })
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
      reply(Date.now() <= click.expires ? { email: click.email } : '')
      return
    }
    if (message?.type === requestStartType) {
      if (sender.id && sender.id !== api.runtime.id) return
      const windowId = sender.tab?.windowId ?? message.windowId
      void openPanel({ windowId, id: message.sourceTabId, incognito: false })
      reply(true)
      return
    }
    if (message?.type === focusType) {
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || senderPage(sender) !== panelURL) return
      void api.storage.session.get(setupStatusKey).then(stored => {
        if (stored[setupStatusKey]?.status?.tabId !== message.tabId) return false
        return focusChatGPTTab(api, sender.tab?.windowId, message.tabId)
      }).then(reply, () => reply(false))
      return true
    }
  })
}
