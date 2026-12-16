export const setupKey = 'antChatGPTEmailSetup'
export const setupStatusKey = 'antChatGPTEmailSetupStatus'
const handoffPage = 'handoff.html'

function canWrite() {
  if (!globalThis.chrome?.storage?.session || !chrome.runtime?.id) return false
  if (!globalThis.window) return true
  if (window !== window.top) return false
  const url = location.href.split(/[?#]/, 1)[0]
  return url === chrome.runtime.getURL(handoffPage) || url === chrome.runtime.getURL('panel.html')
}

export function normalizeEmailAddress(email) {
  const address = typeof email === 'string' ? email.trim() : ''
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? address : ''
}

export function sameEmailAddress(left, right) {
  const address = normalizeEmailAddress(left)
  return address !== '' && address.toLowerCase() === normalizeEmailAddress(right).toLowerCase()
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

export function mailboxLine(rawInfo, email) {
  const lines = String(rawInfo || '').split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean)
  const want = normalizeEmailAddress(email).toLowerCase()
  let fallback = ''
  for (const line of lines) {
    const parts = line.split('|')
    if (parts.length < 4 || parts.some(part => !part.trim())) continue
    if (parts[0].trim().toLowerCase() === want) return line
    if (!fallback) fallback = line
  }
  return fallback
}

export function normalizeSetupRecord(input = {}) {
  const email = normalizeEmailAddress(input.email)
  const rawInfo = typeof input.rawInfo === 'string' ? input.rawInfo : typeof input.raw_info === 'string' ? input.raw_info : ''
  if (!email || !mailboxLine(rawInfo, email)) return null
  const totpSecret = typeof input.totpSecret === 'string' ? input.totpSecret : typeof input.totp_secret === 'string' ? input.totp_secret : ''
  const hasPassword = input.hasPassword === true || (typeof input.password === 'string' && input.password.trim() !== '')
  return {
    email,
    rawInfo,
    site: normalizeVaultSite(input.site),
    recordId: normalizeRecordID(input.recordId || input.record_id),
    totpSecret,
    hasPassword,
  }
}

export async function stageChatGPTEmailSetup(input) {
  if (!canWrite()) return false
  const record = normalizeSetupRecord(input)
  if (!record) return false
  try {
    await chrome.storage.session.set({ [setupKey]: record })
    await chrome.storage.local?.set?.({ [setupKey]: record }).catch(() => {})
    return true
  } catch {
    return false
  }
}

export async function clearChatGPTEmailSetup() {
  if (!canWrite()) return false
  try {
    await chrome.storage.session.remove([setupKey, setupStatusKey])
    await chrome.storage.local?.remove?.([setupKey]).catch(() => {})
    return true
  } catch {
    return false
  }
}

export async function readChatGPTEmailSetup(storage) {
  const areas = storage ? [storage] : [chrome.storage.session, chrome.storage.local]
  for (const area of areas) {
    try {
      const stored = await area.get([setupKey])
      const record = normalizeSetupRecord(stored[setupKey] || {})
      if (record) return record
    } catch { /* try the next area */ }
  }
  return null
}
