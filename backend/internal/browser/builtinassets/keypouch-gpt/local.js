import { accountEmail, normalizeVaultSite, VaultError } from './vault.js'

import { localLoginAttempt, receiptToken } from './receipt.js'

export const localKey = 'antLocalGPT'

// The desktop writes one complete snapshot to this extension's trusted,
// in-memory storage on startup or sync. An absent entry allows legacy login.
// A broken entry is an error; falling back could select a different account.
async function snapshot(passwordOnly = false) {
  let entry
  try {
    entry = (await chrome.storage.session.get(localKey))[localKey]
  } catch {
    throw new VaultError('local_storage')
  }
  if (entry === undefined) return null
  return passwordOnly ? validatePasswordRecord(entry) : validateLocalRecord(entry)
}

function validatePasswordRecord(entry) {
  if (!entry || !Number.isSafeInteger(entry.recordId) || entry.recordId <= 0 ||
      !entry.email || accountEmail(entry.email) !== entry.email ||
      typeof entry.password !== 'string') {
    throw new VaultError('local_storage')
  }
  try {
    // Ant preserves the configured host spelling and explicit default port.
    normalizeVaultSite(entry.site)
  } catch {
    throw new VaultError('local_storage')
  }
  return entry
}

export function validateLocalRecord(entry) {
  validatePasswordRecord(entry)
  if (typeof entry.totpSecret !== 'string') throw new VaultError('local_storage')
  return entry
}

async function selectedSnapshot(record, signal, passwordOnly = false) {
  const entry = await snapshot(passwordOnly)
  signal.throwIfAborted()
  if (!entry || entry.recordId !== record.id || entry.email !== record.email || entry.site !== record.site) {
    throw new VaultError('local_changed')
  }
  return entry
}

function accountSummary(entry) {
  return { id: entry.recordId, site: entry.site, email: entry.email, hasPassword: !!entry.password, hasTOTP: !!entry.totpSecret }
}

export const localVault = {
  async account() {
    const entry = await snapshot()
    return entry ? accountSummary(entry) : null
  },
  async passwordRecord() {
    const entry = await snapshot(true)
    return entry?.password ? { id: entry.recordId, site: entry.site, email: entry.email } : null
  },
  async passwordLogin(record, signal) {
    const entry = await selectedSnapshot(record, signal, true)
    if (!entry.password) throw new VaultError('local_changed')
    return { email: entry.email, password: entry.password }
  },
  async login(record, signal, report = true) {
    const entry = await selectedSnapshot(record, signal)
    const attempt = report && await localLoginAttempt(entry, signal)
    signal.throwIfAborted()
    return { email: entry.email, password: entry.password, totpSecret: entry.totpSecret, ...(attempt && { attempt }) }
  },
}

// A web request receives its own account in this tab. The existing synced
// account in Chrome storage is never read or replaced by this request.
export function requestedGPTLogin(ticket, value) {
  let entry = validateLocalRecord(value)
  if (!receiptToken(ticket) || typeof entry.loginBinding !== 'string' || !entry.loginBinding.startsWith(ticket + '.')) {
    throw new VaultError('login_request')
  }
  const presetAttempt = receiptToken(value.loginAttempt)
  return {
    record: accountSummary(entry),
    vault: {
      async login(_record, signal) {
        const current = entry
        entry = null
        signal.throwIfAborted()
        if (!current) throw new VaultError('login_request')
        const attempt = presetAttempt || await localLoginAttempt(current, signal)
        signal.throwIfAborted()
        return { email: current.email, password: current.password, totpSecret: current.totpSecret, ...(attempt && { attempt }) }
      },
    },
  }
}
