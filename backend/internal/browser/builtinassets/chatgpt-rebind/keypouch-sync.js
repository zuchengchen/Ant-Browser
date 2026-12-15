import { normalizeEmailAddress, normalizeRecordID, normalizeVaultSite } from './stage.js'

const appliedPrefix = 'ant-browser://chatgpt-rebind/applied/'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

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

async function vaultFetch(site, path, options = {}) {
  const url = site + path
  const headers = { Accept: 'application/json' }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    if (options.csrf) headers['X-CSRF-Token'] = options.csrf
  }
  const response = await fetch(url, {
    method: options.method || 'GET',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
  if (response.redirected || (response.url && response.url !== url)) throw new Error('无法连接 KeyPouch 站点。')
  if (response.status === 401) {
    const error = new Error('unauthorized')
    error.code = 'unauthorized'
    throw error
  }
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(typeof body.message === 'string' && body.message ? body.message : `KeyPouch 返回 HTTP ${response.status}`)
    error.code = typeof body.error === 'string' ? body.error : 'http'
    error.status = response.status
    error.body = body
    throw error
  }
  return body
}

async function readSession(site) {
  try {
    const session = await vaultFetch(site, '/api/session')
    return typeof session?.csrf === 'string' && session.csrf ? session : null
  } catch (error) {
    if (error.code === 'unauthorized') return null
    throw error
  }
}

async function waitForKeyPouchSession(site, onStatus) {
  let session = await readSession(site)
  if (session) return session
  onStatus?.('请在打开的 KeyPouch 标签页登录，登录后会把账号名改为 Outlook 邮箱。')
  const existing = (await chrome.tabs.query({})).find(tab => (tab.url || '').startsWith(site + '/'))
  const tab = existing?.id ? await chrome.tabs.update(existing.id, { url: site + '/' })
    : await chrome.tabs.create({ url: site + '/', active: false })
  const deadline = Date.now() + 180000
  while (Date.now() < deadline) {
    await sleep(2000)
    try { await chrome.tabs.get(tab.id) } catch { /* user closed the tab; keep polling cookies */ }
    session = await readSession(site)
    if (session) return session
  }
  throw new Error('KeyPouch 未登录，账号名未写入站点。')
}

function recordPayload(record, username) {
  const payload = {
    group_id: record.group_id,
    prefix: typeof record.prefix === 'string' ? record.prefix : '',
    username,
    password: typeof record.password === 'string' ? record.password : '',
    totp_secret: typeof record.totp_secret === 'string' ? record.totp_secret : '',
    fields: record.fields && typeof record.fields === 'object' && !Array.isArray(record.fields) ? record.fields : {},
    version: record.version,
  }
  if (typeof record.deleted === 'boolean') payload.deleted = record.deleted
  if (record.manual_login_status !== undefined) payload.manual_login_status = record.manual_login_status
  if (record.api_test_receipt) payload.api_test_receipt = record.api_test_receipt
  return payload
}

async function putRecordUsername(site, csrf, record, username, allowDuplicate) {
  const payload = recordPayload(record, username)
  if (allowDuplicate) payload.allow_duplicate_email = true
  return vaultFetch(site, `/api/records/${record.id}`, { method: 'PUT', csrf, body: payload })
}

export async function syncKeyPouchUsername(mailbox, onStatus) {
  const site = normalizeVaultSite(mailbox?.site)
  const recordId = normalizeRecordID(mailbox?.recordId)
  const username = normalizeEmailAddress(mailbox?.outlookEmail)
  if (!username) throw new Error('Outlook 邮箱无效，无法写入 KeyPouch。')
  if (!site || !recordId) return { skipped: 'missing' }
  onStatus?.(`正在把 KeyPouch 账号名改为 ${username}。`)
  const session = await waitForKeyPouchSession(site, onStatus)
  let record = await vaultFetch(site, `/api/records/${recordId}`)
  if (record?.id !== recordId || record.deleted_at) throw new Error('KeyPouch 未找到对应记录。')
  if (typeof record.password !== 'string' || typeof record.totp_secret !== 'string' || !Number.isSafeInteger(record.version)) {
    throw new Error('KeyPouch 记录不完整，未改账号名。')
  }
  if (normalizeEmailAddress(record.username) && record.username.trim().toLowerCase() === username.toLowerCase()) {
    return { skipped: 'current' }
  }
  try {
    record = await putRecordUsername(site, session.csrf, record, username, false)
  } catch (error) {
    if (error.code === 'duplicate_email') {
      record = await putRecordUsername(site, session.csrf, record, username, true)
    } else if (error.code === 'conflict') {
      record = await vaultFetch(site, `/api/records/${recordId}`)
      record = await putRecordUsername(site, session.csrf, record, username, false)
    } else {
      throw error
    }
  }
  if (!record || record.id !== recordId || record.username?.trim().toLowerCase() !== username.toLowerCase()) {
    throw new Error('KeyPouch 账号名尚未变为 Outlook 邮箱。')
  }
  return { updated: true }
}

export async function notifyAntRebindApplied(applied) {
  const body = {
    profileId: applied?.profileId || '',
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
      if (!response.ok || response.redirected) return { ok: false, conflict: response.status === 409, saveFailed: response.status === 500 }
      return await response.json().catch(() => null)
    } catch (error) {
      if (error?.name === 'TimeoutError') return { ok: false }
      // The desktop may be listening on the other local port.
    }
  }
  if (body.checkOnly) return { ok: false }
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
