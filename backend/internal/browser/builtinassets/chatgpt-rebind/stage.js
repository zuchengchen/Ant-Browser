export const rebindKey = 'antChatGPTRebind'

export function withRebindTask(run) {
  return navigator.locks.request(rebindKey, { ifAvailable: true }, lock => lock ? run() : false)
}
export const rebindOutlookEmailKey = 'antChatGPTRebindOutlookEmail'
export const rebindStatusKey = 'antChatGPTRebindStatus'
const handoffPage = 'handoff.html'

function canWriteMailbox() {
  if (!globalThis.window || window !== window.top || !globalThis.chrome?.storage?.session || !chrome.runtime?.id) return false
  const url = location.href
  return url === chrome.runtime.getURL(handoffPage) || url.split(/[?#]/, 1)[0] === chrome.runtime.getURL('panel.html')
}

export function normalizeEmailAddress(email) {
  const address = typeof email === 'string' ? email.trim() : ''
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : ''
}

export function sameEmailAddress(left, right) {
  const address = normalizeEmailAddress(left)
  return address !== '' && address.toLowerCase() === normalizeEmailAddress(right).toLowerCase()
}

export function extractEmailAddress(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const match = text.match(/(?:^|\s)([^\s<>@]+@[^\s<>@]+\.[a-z]{2,})(?:$|\s)/i)
  return match ? normalizeEmailAddress(match[1]) : ''
}

export function normalizeEmailCodeURL(value) {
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

export function normalizeRecordID(value) {
  const id = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isSafeInteger(id) && id > 0 ? id : 0
}

export function normalizeVaultSite(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.search || parsed.hash) return ''
    if (parsed.pathname !== '/' && parsed.pathname !== '') return ''
    return parsed.origin
  } catch {
    return ''
  }
}

export function normalizeRebindMailbox(input = {}) {
  const outlookEmail = normalizeEmailAddress(input.outlookEmail || input.email)
  const emailCodeURL = normalizeEmailCodeURL(input.emailCodeURL || input.email_code_url)
  const gptEmail = normalizeEmailAddress(input.gptEmail)
  const accountName = typeof input.accountName === 'string' ? input.accountName.trim() : ''
  if (!outlookEmail) return null
  return {
    outlookEmail,
    emailCodeURL,
    gptEmail,
    gptPassword: typeof input.gptPassword === 'string' ? input.gptPassword : '',
    totpSecret: typeof input.totpSecret === 'string' ? input.totpSecret : '',
    site: normalizeVaultSite(input.site),
    recordId: normalizeRecordID(input.recordId),
    ...(typeof input.profileId === 'string' && input.profileId ? { profileId: input.profileId } : {}),
    accountName,
  }
}

export function rebindMailboxView(stored) {
  const address = normalizeEmailAddress(stored[rebindOutlookEmailKey])
  const mailbox = normalizeRebindMailbox(stored[rebindKey] || {})
  if (mailbox && (!address || sameEmailAddress(address, mailbox.outlookEmail))) {
    return { outlookEmail: address || mailbox.outlookEmail, mailbox }
  }
  return { outlookEmail: address, mailbox: null }
}

export async function stageChatGPTRebind(input) {
  if (!canWriteMailbox()) return false
  const mailbox = normalizeRebindMailbox(input)
  if (!mailbox) return false
  try {
    await chrome.storage.session.set({ [rebindKey]: mailbox })
    return true
  } catch {
    return false
  }
}

export async function stageChatGPTRebindOutlookEmail(email) {
  if (!canWriteMailbox()) return false
  const address = normalizeEmailAddress(email)
  if (!address) return false
  try {
    const stored = await chrome.storage.session.get([rebindKey])
    const mailbox = normalizeRebindMailbox(stored[rebindKey] || {})
    const next = {
      [rebindOutlookEmailKey]: address,
      [rebindStatusKey]: null,
    }
    if (!mailbox || !sameEmailAddress(address, mailbox.outlookEmail)) {
      next[rebindKey] = null
    }
    await chrome.storage.session.set(next)
    return true
  } catch {
    return false
  }
}

export async function clearChatGPTRebind() {
  if (!canWriteMailbox()) return false
  try {
    await chrome.storage.session.remove([rebindKey, rebindOutlookEmailKey, rebindStatusKey])
    return true
  } catch {
    return false
  }
}

export async function readChatGPTRebind(storage = chrome.storage.session) {
  try {
    const stored = await storage.get([rebindKey, rebindOutlookEmailKey])
    return rebindMailboxView(stored).mailbox
  } catch {
    return null
  }
}
