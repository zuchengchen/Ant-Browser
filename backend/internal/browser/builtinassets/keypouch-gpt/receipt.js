import { normalizeVaultSite } from './vault.js'

// Login remains usable when a receipt cannot be delivered, offline or with
// older servers. Neither a page error nor a missing receipt changes the verdict.
async function post(site, path, data, signal) {
  const url = normalizeVaultSite(site) + path
  const headers = { 'Content-Type': 'application/json' }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (signal?.aborted) cancel()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, 3500)
  try {
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(data), credentials: 'omit',
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
    })
    if (!response.ok || response.redirected || (response.url && response.url !== url)) return null
    return await response.json()
  } catch { return null }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel) }
}

export function receiptToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value) ? value : undefined
}

export async function localLoginAttempt(entry, signal) {
  if (typeof entry.loginBinding !== 'string' || !/^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/.test(entry.loginBinding)) return
  const reply = await post(entry.site, '/api/gpt-plugin/local-login-attempt', { binding: entry.loginBinding }, signal)
  return receiptToken(reply?.attempt)
}

export async function sendLoginResult(site, attempt, email, result, signal) {
  const mapped = result === 'totp_rejected' ? 'rejected' : result
  if (!receiptToken(attempt) || !['success', 'rejected'].includes(mapped)) return
  const reply = await post(site, '/api/gpt-plugin/login-result', { attempt, email, result: mapped }, signal)
  return reply !== null
}

// The address comes from the verified desktop handoff. Neither the website
// nor a vault response can choose a host or supply a desktop authorization.
async function desktopReceipt(binding, email, signal, fields = {}) {
  if (!Number.isInteger(binding?.port) || binding.port < 1 || binding.port > 65535 ||
      typeof binding.grant !== 'string' || !/^[a-f0-9]{64}$/.test(binding.grant)) return null
  return post('http://127.0.0.1:' + binding.port, '/gpt-login/receipt', { grant: binding.grant, email, ...fields }, signal)
}

export async function desktopLoginAttempt(binding, email, signal) {
  const reply = await desktopReceipt(binding, email, signal)
  return receiptToken(reply?.attempt)
}

export async function sendDesktopLoginResult(binding, attempt, email, result, signal) {
  if (!receiptToken(attempt) || !['success', 'rejected', 'totp_rejected'].includes(result)) return null
  const reply = await desktopReceipt(binding, email, signal, { attempt, result })
  return reply?.localSaved === true ? reply : null
}
