import { outlookSignInPage } from './sign-in-page.js'

export const outlookSelectorURL = 'https://outlook.live.com/mail/?prompt=select_account'
const loginOrigins = new Set(['https://login.microsoftonline.com', 'https://login.live.com'])
const outlookOrigin = 'https://outlook.live.com'
const handoffPage = 'handoff.html'
const requestType = 'start-outlook-login'
const readyType = 'outlook-login-ready'
const ticketPrefix = 'outlook-open:'
const ticketLifetime = 60 * 60 * 1000
const loginLifetime = 75_000
const pageSettleTime = 12_000

export async function waitForOutlookLoginWorker() {
  if (location.href !== chrome.runtime.getURL(handoffPage)) return false

  // Time out inside the page so a stranded message does not hold the CDP
  // connection until the entire handoff budget expires.
  for (let attempt = 0; attempt < 3; attempt++) {
    let timer
    try {
      const reply = await Promise.race([
        chrome.runtime.sendMessage({ type: readyType }),
        new Promise(resolve => { timer = setTimeout(resolve, 600, false) }),
      ])
      if (reply === true) return true
    } catch {
      // The worker may still be starting.
    } finally {
      clearTimeout(timer)
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

export async function startOutlookLogin(ticket, email, password) {
  if (location.href !== chrome.runtime.getURL(handoffPage)) return false
  try {
    return await chrome.runtime.sendMessage({ type: requestType, ticket, email, password }) === true
  } catch {
    return false
  }
}

export function registerOutlookWorker(api) {
  api.action.onClicked.addListener(({ windowId }) => {
    api.tabs.create({ windowId, url: outlookSelectorURL })
      .catch(() => console.warn('无法打开 Outlook 登录页'))
  })
  registerOutlookLogin(api)
}

export function registerOutlookLogin(api) {
  const starting = new Map()
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if ((message?.type !== readyType && message?.type !== requestType) || sender.id !== api.runtime.id ||
        sender.url !== api.runtime.getURL(handoffPage) || sender.frameId !== 0 ||
        !Number.isInteger(sender.tab?.windowId) || sender.tab.windowId < 0) return
    if (message.type === readyType) {
      reply(true)
      return
    }
    const { ticket, email, password } = message
    if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(ticket) ||
        typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email) ||
        typeof password !== 'string' || !password) {
      reply(false)
      return
    }

    if (!starting.has(ticket)) {
      starting.set(ticket, openOutlookAttempt(api, sender.tab.windowId, ticket, { email, password })
        .finally(() => starting.delete(ticket)))
    }
    starting.get(ticket).then(reply, () => reply(false))
    return true
  })
}

async function openOutlookAttempt(api, windowId, ticket, credentials) {
  // Keep only handled ticket markers across service-worker restarts.
  const key = ticketPrefix + ticket
  const session = api.storage.session
  const markers = await session.get(null)
  const now = Date.now()
  if (markers[key] > now) return true
  const expired = Object.keys(markers).filter(name => name.startsWith(ticketPrefix) && markers[name] <= now)
  if (expired.length) await session.remove(expired)

  const { id: tabId } = await api.tabs.create({ windowId, url: outlookSelectorURL })
  if (!Number.isInteger(tabId) || tabId < 0) return false
  await session.set({ [key]: now + ticketLifetime })
  void automateOutlookLogin(api, tabId, credentials)
    .then(state => showOutlookStatus(api, tabId, state))
    .catch(() => {})
  return true
}

async function automateOutlookLogin(api, tabId, credentials) {
  const deadline = Date.now() + loginLifetime
  let step = 'email'
  let settledURL
  let sawPage = false
  let settledAt = Date.now()
  try {
    while (Date.now() < deadline) {
      const tab = await api.tabs.get(tabId)
      const address = tab.url ?? ''
      if (tab.status !== 'complete' || address !== settledURL) {
        settledURL = address
        settledAt = Date.now()
      }
      const loaded = tab.status === 'complete'
      const blank = !address || address === 'about:blank'
      if (loaded && blank && sawPage) return 'continue'
      let awaitingOutlookRedirect = false
      if (loaded && !blank) {
        sawPage = true
        const url = new URL(address)
        if (url.origin === outlookOrigin && /^\/mail(?:\/|$)/.test(url.pathname)) {
          if (step === 'result') return 'check-result'
          // Outlook can finish loading well before its script starts Microsoft sign-in.
          awaitingOutlookRedirect = step === 'email'
        } else if (loginOrigins.has(url.origin)) {
          const [observed] = await api.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            func: outlookSignInPage,
            args: [step, credentials.email],
          })
          if (!observed?.documentId || observed.frameId !== 0) return 'continue'
          if (observed.result === 'rejected' || observed.result === 'continue') return observed.result
          if (observed.result === step && step !== 'result') {
            const value = step === 'email' ? credentials.email : credentials.password
            if (step === 'password') credentials.password = ''
            const [submitted] = await api.scripting.executeScript({
              target: { tabId, documentIds: [observed.documentId] },
              func: outlookSignInPage,
              args: [step, credentials.email, value],
            })
            if (submitted?.result !== 'submitted' || submitted.documentId !== observed.documentId) return 'continue'
            step = step === 'email' ? 'password' : 'result'
            settledAt = Date.now()
          }
        } else {
          return 'continue'
        }
      }
      if (!awaitingOutlookRedirect && Date.now() - settledAt >= pageSettleTime) return 'continue'
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return 'continue'
  } catch {
    return 'continue'
  } finally {
    credentials.email = ''
    credentials.password = ''
  }
}

async function showOutlookStatus(api, tabId, state) {
  const title = {
    continue: '请在当前页面继续 Outlook 登录',
    rejected: 'Outlook 登录失败，请查看微软页面的提示',
    'check-result': '请在 Outlook 页面确认登录账号',
  }[state]
  await api.action.setTitle({ tabId, title })
  await api.action.setBadgeText({ tabId, text: state === 'check-result' ? '' : '!' })
}
