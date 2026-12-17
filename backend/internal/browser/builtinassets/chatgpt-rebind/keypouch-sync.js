import { normalizeEmailAddress, normalizeRecordID, normalizeVaultSite } from './stage.js'

const appliedPrefix = 'ant-browser://chatgpt-rebind/applied/'

function bytesToBase64Url(bytes) {
  let binary = ''
  bytes.forEach(byte => { binary += String.fromCharCode(byte) })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function encodeChatGPTRebindAppliedLink(applied = {}) {
  const to = normalizeEmailAddress(applied.to)
  const from = normalizeEmailAddress(applied.from) || (typeof applied.from === 'string' ? applied.from.trim() : '')
  const site = normalizeVaultSite(applied.site)
  const recordId = normalizeRecordID(applied.recordId)
  if (!to || !from && !(site && recordId)) return ''
  const body = { from, to }
  if (applied.profileId) body.profileId = applied.profileId
  if (site) body.site = site
  if (recordId) body.recordId = recordId
  return appliedPrefix + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(body)))
}

export async function notifyAntRebindApplied(applied) {
  const body = {
    profileId: applied?.profileId || '',
    recordUid: applied?.recordUid || '',
    version: Number.isSafeInteger(applied?.version) ? applied.version : 0,
    preflight: applied?.preflight === true,
    checkOnly: applied?.checkOnly === true,
    from: applied?.from || '',
    to: applied?.to || '',
    site: applied?.site || '',
    recordId: Number.isSafeInteger(applied?.recordId) ? applied.recordId : 0,
  }
  for (const port of [19876, 19877]) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/api/chatgpt-rebind/applied', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(40_000),
        body: JSON.stringify(body),
      })
      if (response.status === 404) continue
      if (!response.ok || response.redirected) {
        const rejected = await response.json().catch(() => null)
        return { ok: false, bindingRequired: rejected?.bindingRequired === true, conflict: response.status === 409, saveFailed: response.status === 500 }
      }
      return await response.json().catch(() => null)
    } catch (error) {
      if (error?.name === 'TimeoutError') return { ok: false }
      // The desktop may be listening on the other local port.
    }
  }
  if (body.preflight || body.checkOnly || body.version > 0) return { ok: false }
  const url = encodeChatGPTRebindAppliedLink(applied)
  if (!url) return { ok: false }
  try {
    const tab = await chrome.tabs.create({ url, active: false })
    setTimeout(() => { if (tab?.id) chrome.tabs.remove(tab.id).catch(() => {}) }, 4000)
  } catch {
    window.open(url, '_blank', 'noopener')
  }
  return { ok: false, usernameError: 'local-protocol' }
}
