const pickerURL = chrome.runtime.getURL('accounts.html')
const handoffURL = chrome.runtime.getURL('handoff.html')
const loginOrigins = new Set(['https://chatgpt.com', 'https://auth.openai.com'])
const opening = new Set()
const clicks = new Map()

// Schedule input pauses outside the hidden login document's timer budget.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'keypouch-login-delay' || sender.id !== chrome.runtime.id ||
      !loginOrigins.has(sender.origin) || sender.frameId !== 0 || !sender.tab ||
      !Number.isInteger(message.delay) || message.delay < 0 || message.delay > 500) return
  setTimeout(() => reply(true), message.delay)
  return true
})

// A toolbar click or a verified desktop handoff authorizes one tab once.
// Restoring the accounts tab without either signal only shows the account.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'take-toolbar-click' || sender.id !== chrome.runtime.id ||
      sender.url !== pickerURL || sender.frameId !== 0 || !sender.tab) return
  const click = clicks.get(sender.tab.id)
  clicks.delete(sender.tab.id)
  reply(click && click.deadline >= Date.now() ? click.intent : false)
})
chrome.tabs.onRemoved.addListener(tabId => clicks.delete(tabId))

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'keypouch-start-login' || sender.id !== chrome.runtime.id ||
      sender.url !== handoffURL || sender.frameId !== 0 || !sender.tab ||
      typeof message.ticket !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(message.ticket)) return
  showPicker(sender.tab.windowId, message.ticket).then(reply, () => reply(false))
  return true
})

chrome.action.onClicked.addListener(tab => showPicker(tab.windowId, true).catch(() => {}))

async function showPicker(windowId, intent) {
  if (opening.has(windowId)) return false
  opening.add(windowId)
  try {
    const contexts = await chrome.runtime.getContexts?.({ contextTypes: ['TAB'], windowIds: [windowId], documentUrls: [pickerURL] })
    if (contexts?.length) {
      const tabId = contexts[0].tabId
      try {
        clicks.set(tabId, { deadline: Date.now() + 30_000, intent })
        await chrome.tabs.update(tabId, { active: true })
        // An already open picker consumes the click immediately. A picker
        // still starting up will request it in its initial page load.
        await chrome.runtime.sendMessage({ type: 'toolbar-click', tabId }).catch(() => {})
        return true
      } catch {
        clicks.delete(tabId)
        // The picker can close between enumeration and activation.
      }
    }
    const picker = await chrome.tabs.create({ windowId, url: 'about:blank', active: false })
    clicks.set(picker.id, { deadline: Date.now() + 30_000, intent })
    try {
      await chrome.tabs.update(picker.id, { url: pickerURL, active: true })
      return true
    } catch {
      clicks.delete(picker.id)
      return false
    }
  } finally {
    opening.delete(windowId)
  }
}
