import { outlookSignInPage } from './sign-in-page.js'
import { handleRecoveryReturnMessage, recoveryPromptURL } from './recovery-return-worker.js'

export const outlookSelectorURL = 'https://outlook.live.com/mail/?prompt=select_account'
const loginOrigins = new Set(['https://login.microsoftonline.com', 'https://login.live.com'])
const outlookOrigin = 'https://outlook.live.com'
const handoffPage = 'handoff.html'
const readyType = 'outlook-login-ready'
const loginKey = 'antOutlookLogin'
const recoveryNextKey = 'outlookRecoveryNextEmail'
const loginLifetime = 75_000
const pageSettleTime = 12_000

function inHandoffPage() {
  return window === window.top && location.href === chrome.runtime.getURL(handoffPage)
}

function normalizeEmailAddress(email) {
  const address = typeof email === 'string' ? email.trim() : ''
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : ''
}

function normalizeEmailCodeURL(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || /\s/.test(text)) return ''
  try {
    const parsed = new URL(text)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username) return ''
    return text
  } catch {
    return ''
  }
}

function normalizeOutlookCredentials(email, password, emailCodeURL) {
  const address = normalizeEmailAddress(email)
  if (!address || typeof password !== 'string' || !password.trim()) return null
  const credentials = { email: address, password }
  const inbox = normalizeEmailCodeURL(emailCodeURL)
  if (inbox) credentials.emailCodeURL = inbox
  return credentials
}

export async function waitForOutlookLoginWorker() {
  if (!inHandoffPage()) return false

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

export async function stageOutlookLogin(email, password, autoNextEmail = '', emailCodeURL = '') {
  if (!inHandoffPage()) return false
  const credentials = normalizeOutlookCredentials(email, password, emailCodeURL)
  if (!credentials) return false
  try {
    await chrome.storage.session.set({
      [loginKey]: credentials,
      [recoveryNextKey]: normalizeEmailAddress(autoNextEmail),
    })
    return true
  } catch {
    return false
  }
}

export function registerOutlookWorker(api) {
  let attemptActive = false
  api.action.onClicked.addListener(async ({ windowId }) => {
    if (attemptActive || !Number.isInteger(windowId) || windowId < 0) return
    attemptActive = true
    try {
      const credentials = await readOutlookCredentials(api)
      const { id: tabId } = await api.tabs.create({ windowId, url: outlookSelectorURL, active: false })
      if (credentials?.emailCodeURL) {
        await api.tabs.create({ windowId, url: credentials.emailCodeURL, active: false }).catch(() => {})
      }
      if (!credentials || !Number.isInteger(tabId) || tabId < 0) return
      const state = await automateOutlookLogin(api, tabId, credentials)
      await showOutlookStatus(api, tabId, state).catch(() => {})
    } catch {
      console.warn('无法打开 Outlook 登录页')
    } finally {
      attemptActive = false
    }
  })
  registerOutlookLogin(api)
}

export function registerOutlookLogin(api) {
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== readyType) return handleRecoveryReturnMessage(api, message, sender, reply)
    if (sender.id !== api.runtime.id ||
        sender.url !== api.runtime.getURL(handoffPage) || sender.frameId !== 0 ||
        !Number.isInteger(sender.tab?.windowId) || sender.tab.windowId < 0) return
    reply(true)
  })
}

async function readOutlookCredentials(api) {
  try {
    const stored = await api.storage.session.get([loginKey, recoveryNextKey])
    const saved = stored[loginKey]
    const credentials = normalizeOutlookCredentials(saved?.email, saved?.password, saved?.emailCodeURL)
    if (credentials) credentials.autoNextEmail = normalizeEmailAddress(stored[recoveryNextKey])
    return credentials
  } catch {
    return null
  }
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
      const url = loaded && !blank ? new URL(address) : null
      if (loaded && step === 'result' && credentials.autoNextEmail &&
          (tab.url === undefined || (url && url.origin + url.pathname === recoveryPromptURL))) {
        // Chrome can omit the recovery URL from tabs.get. Only this extension's
        // content script in the login tab's top frame can receive the message.
        await api.tabs.sendMessage(tabId, {
          type: 'outlook-login-recovery-next', email: credentials.autoNextEmail,
        }, { frameId: 0 })
        return 'continue'
      }
      if (loaded && blank && sawPage) return 'continue'
      let awaitingOutlookRedirect = false
      if (url) {
        sawPage = true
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
