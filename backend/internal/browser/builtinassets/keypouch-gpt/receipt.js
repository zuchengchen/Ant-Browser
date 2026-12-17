// Only the verified Ant handoff can authorize a receipt. Never take a host,
// path or redirect from a record, including snapshots left by older builds.
async function desktopReceipt(binding, email, signal, fields = {}) {
  if (!Number.isInteger(binding?.port) || binding.port < 1 || binding.port > 65535 ||
      typeof binding.grant !== 'string' || !/^[a-f0-9]{64}$/.test(binding.grant)) return null
  const url = 'http://127.0.0.1:' + binding.port + '/gpt-login/receipt'
  const data = { grant: binding.grant, email, ...fields }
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

function receiptToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value) ? value : undefined
}

export async function desktopLoginAttempt(binding, email, signal) {
  const reply = await desktopReceipt(binding, email, signal)
  return receiptToken(reply?.attempt)
}

export async function sendDesktopLoginResult(binding, attempt, email, result, signal) {
  if (!receiptToken(attempt) || !['success', 'rejected', 'totp_rejected', 'totp_verified'].includes(result)) return null
  const reply = await desktopReceipt(binding, email, signal, { attempt, result })
  return reply?.localSaved === true ? reply : null
}
