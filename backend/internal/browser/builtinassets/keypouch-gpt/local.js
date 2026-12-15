import { accountEmail, normalizeVaultSite, VaultError } from './vault.js'

import { desktopLoginAttempt, localLoginAttempt, receiptToken } from './receipt.js'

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
    // A local grant is exclusive. A stale/locked desktop must not redirect
    // this attempt to a web binding from an earlier credential snapshot.
    if (report && 'desktopLogin' in entry) {
      const attempt = await desktopLoginAttempt(entry.desktopLogin, entry.email, signal)
      signal.throwIfAborted()
      return { email: entry.email, password: entry.password, totpSecret: entry.totpSecret,
        desktopLogin: entry.desktopLogin, attempt }
    }
    const attempt = report && await localLoginAttempt(entry, signal)
    signal.throwIfAborted()
    return { email: entry.email, password: entry.password, totpSecret: entry.totpSecret, ...(attempt && { attempt }) }
  },
}

export function requestedGPTLogin(ticket, value) {
  const entry = validateLocalRecord(value)
  if (!receiptToken(ticket) || typeof entry.loginBinding !== 'string' || !entry.loginBinding.startsWith(ticket + '.')) {
    throw new VaultError('login_request')
  }
  const presetAttempt = receiptToken(value.loginAttempt)
  return oneTimeGPTLogin(entry, (current, signal) => presetAttempt || localLoginAttempt(current, signal))
}

export function desktopGPTLogin(value) {
  const entry = validateLocalRecord(value)
  if ('loginBinding' in entry || 'loginAttempt' in entry || 'desktopLogin' in entry) throw new VaultError('login_request')
  return oneTimeGPTLogin(entry)
}

// Each request owns its account for this tab only. Keep the instance's
// saved account untouched and claim receipts only for signed web requests.
function oneTimeGPTLogin(entry, getAttempt) {
  return {
    record: accountSummary(entry),
    vault: {
      async login(_record, signal) {
        const current = entry
        entry = null
        signal.throwIfAborted()
        if (!current) throw new VaultError('login_request')
        const attempt = await getAttempt?.(current, signal)
        signal.throwIfAborted()
        return { email: current.email, password: current.password, totpSecret: current.totpSecret, ...(attempt && { attempt }) }
      },
    },
  }
}
