import { steps } from './run.js'

const panelPage = 'panel.html'
const readyType = 'chatgpt-rebind-ready'
const startType = 'chatgpt-rebind-start'
const statusType = 'chatgpt-rebind-status'
const focusType = 'chatgpt-rebind-focus'

function panelURL() {
  return chrome.runtime.getURL(panelPage)
}

export async function waitForRebindWorker() {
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

export function registerChatGPTRebindWorker(api) {
  async function openPanel(windowId, run) {
    if (!Number.isInteger(windowId) || windowId < 0) return
    const url = panelURL() + (run ? '#run' : '')
    const existing = (await api.tabs.query({ windowId, url: panelURL() + '*' }))[0]
      || (await api.tabs.query({ windowId })).find(tab => (tab.url || '').startsWith(panelURL()))
    if (existing?.id) {
      await api.tabs.update(existing.id, { url, active: true })
      if (run) await api.tabs.sendMessage(existing.id, { type: startType }).catch(() => {})
      return
    }
    await api.tabs.create({ windowId, url, active: true })
  }
  api.action.onClicked.addListener(({ windowId, incognito }) => {
    if (incognito !== false) return
    void openPanel(windowId, true)
  })
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type === readyType) {
      if (sender.id !== api.runtime.id || sender.url !== api.runtime.getURL('handoff.html') || sender.frameId !== 0) return
      reply(true)
      return
    }
    if (message?.type === focusType) {
      if (sender.id !== api.runtime.id || sender.url !== panelURL()) return
      api.tabs.query({ windowId: sender.tab?.windowId }).then(tabs => {
        const chat = tabs.find(tab => /^https:\/\/chatgpt\.com\//.test(tab.url || ''))
        if (chat) return api.tabs.update(chat.id, { active: true })
      }).finally(() => reply(true))
      return true
    }
    if (message?.type === statusType) {
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || !sender.url?.startsWith(panelURL())) return
      void publishStatus(api, sender.tab?.id, message.mailbox, message.status).then(() => reply(true), () => reply(false))
      return true
    }
  })
}

async function publishStatus(api, tabId, mailbox, status) {
  if (!Number.isInteger(tabId)) return
  await api.storage.session.set({
    antChatGPTRebindStatus: { mailbox, status, steps, at: Date.now() },
  })
  await api.tabs.sendMessage(tabId, { type: statusType, mailbox, status, steps }).catch(() => {})
}
