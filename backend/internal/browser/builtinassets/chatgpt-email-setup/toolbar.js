import { readChatGPTEmailSetup, stageChatGPTEmailSetup } from './stage.js'
import { fetchLocalChatGPTEmailSetup } from './sync.js'

const panelPage = 'panel.html'
const runnerPage = 'runner.html'
const readyType = 'chatgpt-email-setup-ready'
const claimClickType = 'chatgpt-email-setup-claim-click'
const focusType = 'chatgpt-email-setup-focus'
const requestStartType = 'chatgpt-email-setup-request-start'

export function isChatGPTWorkTab(url) {
  return /^https:\/\/(?:chatgpt\.com|auth\.openai\.com|chat\.openai\.com)(?:\/|$|\?)/i.test(url || '')
}

export async function focusChatGPTTab(api, windowId) {
  const tabs = await api.tabs.query(Number.isInteger(windowId) ? { windowId } : {}).catch(() => [])
  const ranked = [
    tab => /^https:\/\/chatgpt\.com(?:\/|$|\?)/i.test(tab.url || tab.pendingUrl || ''),
    tab => /^https:\/\/auth\.openai\.com(?:\/|$|\?)/i.test(tab.url || tab.pendingUrl || ''),
    tab => /^https:\/\/chat\.openai\.com(?:\/|$|\?)/i.test(tab.url || tab.pendingUrl || ''),
  ]
  let chat
  for (const test of ranked) {
    chat = tabs.find(tab => tab?.id && test(tab))
    if (chat) break
  }
  if (chat?.id) {
    await api.tabs.update(chat.id, { active: true })
    return chat.id
  }
  const created = await api.tabs.create({
    ...(Number.isInteger(windowId) ? { windowId } : {}),
    url: 'https://chatgpt.com/',
    active: true,
  })
  return created?.id || 0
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
  const runnerURL = api.runtime.getURL(runnerPage)
  const toolbarClicks = new Map()
  function senderPage(sender) {
    return sender.url?.split('#')[0]
  }
  function isRunnerTab(tab) {
    const url = tab?.url || tab?.pendingUrl || ''
    return url === runnerURL || url.startsWith(runnerURL)
  }
  async function closeRunnerTabs() {
    const tabs = await api.tabs.query({}).catch(() => [])
    for (const tab of tabs) {
      if (tab?.id && isRunnerTab(tab)) await api.tabs.remove(tab.id).catch(() => {})
    }
  }
  api.tabs.onCreated.addListener(tab => {
    if (tab?.id && isRunnerTab(tab)) void api.tabs.remove(tab.id).catch(() => {})
  })
  api.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (isRunnerTab({ url: change.url, pendingUrl: tab?.pendingUrl, ...tab })) void api.tabs.remove(tabId).catch(() => {})
  })
  void closeRunnerTabs()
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
      toolbarClicks.set(windowId, { token, email: record.email, tabId: tab.id, expires: Date.now() + 10_000 })
      url += '#run=' + token
    }
    const existing = (await api.tabs.query({ windowId, url: panelURL + '*' }))[0]
      || (await api.tabs.query({ windowId })).find(item => (item.url || '').startsWith(panelURL))
    if (existing?.id) {
      await api.tabs.update(existing.id, { url, active: true })
      return
    }
    await api.tabs.create({ windowId, url, active: true })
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
    if (message?.type === requestStartType) {
      if (sender.id && sender.id !== api.runtime.id) return
      const windowId = sender.tab?.windowId ?? message.windowId
      void openPanel({ windowId, id: message.sourceTabId, incognito: false })
      reply(true)
      return
    }
    if (message?.type === focusType) {
      if (sender.id !== api.runtime.id || senderPage(sender) !== panelURL) return
      void focusChatGPTTab(api, sender.tab?.windowId).finally(() => reply(true))
      return true
    }
  })
}
