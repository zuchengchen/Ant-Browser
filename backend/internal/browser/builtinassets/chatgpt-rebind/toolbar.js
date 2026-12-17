import { isChatGPTRebindTab, isLoginGPTPickerURL, steps } from './run.js'
import { readChatGPTRebind, rebindStatusKey } from './stage.js'

const panelPage = 'panel.html'
const runnerPage = 'runner.html'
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
  const runnerURL = api.runtime.getURL(runnerPage)
  // Only the toolbar click that opened this URL can start a prepared mailbox.
  const toolbarClicks = new Map()
  function senderPage(sender) {
    return sender.url?.split('#')[0]
  }
  async function openPanel(tab) {
    const windowId = tab?.windowId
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
      || (await api.tabs.query({ windowId })).find(item => (item.url || '').startsWith(panelURL))
    if (existing?.id) {
      await api.tabs.update(existing.id, { url })
      return
    }
    await api.tabs.create({ windowId, url, active: false })
  }
  const version = api.runtime.getManifest?.()?.version
  if (version) api.action.setTitle?.({ title: `换绑 Outlook ${version}` })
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
    if (message?.type === focusType) {
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || senderPage(sender) !== panelURL
          || !Number.isInteger(message.tabId) || !Number.isInteger(sender.tab?.windowId)) return
      api.storage.session.get(rebindStatusKey).then(async stored => {
        if (stored[rebindStatusKey]?.status?.tabId !== message.tabId) return false
        const tab = await api.tabs.get(message.tabId)
        const address = tab.pendingUrl || tab.url
        if (tab.windowId !== sender.tab.windowId || tab.incognito !== false ||
            !(isChatGPTRebindTab(address) || isLoginGPTPickerURL(address))) return false
        await api.tabs.update(tab.id, { active: true })
        return true
      }).then(reply, () => reply(false))
      return true
    }
    if (message?.type === statusType) {
      const page = senderPage(sender)
      if (sender.id !== api.runtime.id || sender.frameId !== 0 || (page !== panelURL && page !== runnerURL)) return
      void api.storage.session.set({
        [rebindStatusKey]: { outlookEmail: message.outlookEmail || message.mailbox?.outlookEmail, status: message.status, steps, at: Date.now() },
      }).then(() => reply(true), () => reply(false))
      return true
    }
  })
}
