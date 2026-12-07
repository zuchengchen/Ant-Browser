export const rebindKey = 'antChatGPTRebind'
const handoffPage = 'handoff.html'

function canWriteMailbox() {
  if (window !== window.top || !chrome?.storage?.session || !chrome.runtime?.id) return false
  const url = location.href
  return url === chrome.runtime.getURL(handoffPage) || url.startsWith(chrome.runtime.getURL('panel.html'))
}

export function normalizeEmailAddress(email) {
  const address = typeof email === 'string' ? email.trim() : ''
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : ''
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
    accountName,
  }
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

export async function clearChatGPTRebind() {
  if (!canWriteMailbox()) return false
  try {
    await chrome.storage.session.remove(rebindKey)
    return true
  } catch {
    return false
  }
}

export async function readChatGPTRebind() {
  try {
    const stored = await chrome.storage.session.get(rebindKey)
    return normalizeRebindMailbox(stored[rebindKey])
  } catch {
    return null
  }
}
