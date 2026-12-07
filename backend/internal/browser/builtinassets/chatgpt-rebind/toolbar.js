import { steps } from './run.js'
import { readChatGPTRebind, rebindStatusKey } from './stage.js'

const panelPage = 'panel.html'
const readyType = 'chatgpt-rebind-ready'
const claimClickType = 'chatgpt-rebind-claim-click'
const statusType = 'chatgpt-rebind-status'
const focusType = 'chatgpt-rebind-focus'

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
  const panelURL = api.runtime.getURL(panelPage)
  // Only the toolbar click that opened this URL can start a prepared mailbox.
  const toolbarClicks = new Map()
  async function openPanel(windowId) {
    if (!Number.isInteger(windowId) || windowId < 0) return
    const mailbox = await readChatGPTRebind(api.storage.session)
    let url = panelURL
    toolbarClicks.delete(windowId)
    if (mailbox) {
      const token = crypto.randomUUID()
      toolbarClicks.set(windowId, { token, email: mailbox.outlookEmail, expires: Date.now() + 10_000 })
      url += '#run=' + token
    }
    const existing = (await api.tabs.query({ windowId, url: panelURL + '*' }))[0]
      || (await api.tabs.query({ windowId })).find(tab => (tab.url || '').startsWith(panelURL))
    if (existing?.id) {
      await api.tabs.update(existing.id, { url, active: true })
      return
    }
    await api.tabs.create({ windowId, url, active: true })
  }
  api.action.onClicked.addListener(({ windowId, incognito }) => {
    if (incognito !== false) return
    void openPanel(windowId)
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
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || sender.url?.split('#')[0] !== panelURL
          || !click || message.token !== click.token) return
      toolbarClicks.delete(windowId)
      reply(Date.now() <= click.expires ? click.email : '')
      return
    }
    if (message?.type === focusType) {
      if (sender.id !== api.runtime.id || sender.url?.split('#')[0] !== panelURL) return
      api.tabs.query({ windowId: sender.tab?.windowId }).then(tabs => {
        const chat = tabs.find(tab => /^https:\/\/chatgpt\.com\//.test(tab.url || ''))
        if (chat) return api.tabs.update(chat.id, { active: true })
      }).finally(() => reply(true))
      return true
    }
    if (message?.type === statusType) {
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || sender.url?.split('#')[0] !== panelURL) return
      void api.storage.session.set({
        [rebindStatusKey]: { outlookEmail: message.outlookEmail || message.mailbox?.outlookEmail, status: message.status, steps, at: Date.now() },
      }).then(() => reply(true), () => reply(false))
      return true
    }
  })
}
