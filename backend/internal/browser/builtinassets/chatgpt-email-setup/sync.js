import { normalizeEmailAddress, normalizeRecordID, normalizeSetupRecord, normalizeVaultSite } from './stage.js'

const appliedPrefix = 'ant-browser://chatgpt-email-setup/applied/'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function bytesToBase64Url(bytes) {
  let binary = ''
  bytes.forEach(byte => { binary += String.fromCharCode(byte) })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function encodeChatGPTEmailSetupAppliedLink(applied = {}) {
  const email = normalizeEmailAddress(applied.email)
  const site = normalizeVaultSite(applied.site)
  const recordId = normalizeRecordID(applied.recordId)
  const password = typeof applied.password === 'string' ? applied.password : ''
  const totpSecret = typeof applied.totpSecret === 'string' ? applied.totpSecret : ''
  if (!email || !site || !recordId || !password && !totpSecret) return ''
  const body = { email, site, recordId }
  if (password) body.password = password
  if (totpSecret) body.totpSecret = totpSecret
  return appliedPrefix + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(body)))
}

export async function fetchLocalChatGPTEmailSetup(email = '') {
  const body = {}
  if (email) body.email = email
  for (const port of [19876, 19877]) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/api/chatgpt-email-setup/record', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
      })
      const result = await response.json().catch(() => null)
      if (!result?.ok) continue
      const record = normalizeSetupRecord({
        email: result.email, rawInfo: result.rawInfo, site: result.site, recordId: result.recordId,
        totpSecret: result.totpSecret, hasPassword: result.hasPassword === true,
      })
      if (record) return record
    } catch { /* try the next local port */ }
  }
  return null
}

export async function notifyAntEmailSetupApplied(applied) {
  const body = {
    email: applied?.email || '',
    recordUid: applied?.recordUid || '',
    version: Number.isSafeInteger(applied?.version) ? applied.version : 0,
    checkOnly: applied?.checkOnly === true,
    site: applied?.site || '',
    recordId: Number.isSafeInteger(applied?.recordId) ? applied.recordId : 0,
    password: applied?.password || '',
    totpSecret: applied?.totpSecret || '',
  }
  for (const port of [19876, 19877]) {
    const url = 'http://127.0.0.1:' + port + '/api/chatgpt-email-setup/applied'
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(25000),
        body: JSON.stringify(body),
      })
      if (response.status === 404) continue
      const result = await response.json().catch(() => null)
      if (!response.ok || response.redirected) {
        return { ok: false, bindingRequired: result?.bindingRequired === true }
      }
      return result
    } catch (error) {
      if (error?.name === 'TimeoutError') return { ok: false }
    }
  }
  return { ok: false }
}

export { sleep }
