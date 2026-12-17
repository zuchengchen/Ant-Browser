import { accountEmail, normalizeVaultSite, VaultError } from './vault.js'
import { desktopLoginAttempt } from './receipt.js'

export const localKey = 'antLocalGPT'

// Only Ant supplies the instance snapshot, held in trusted session storage.
// Missing or invalid data must never trigger a website lookup.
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
    if (report && 'desktopLogin' in entry) {
      const attempt = await desktopLoginAttempt(entry.desktopLogin, entry.email, signal)
      signal.throwIfAborted()
      return { email: entry.email, password: entry.password, totpSecret: entry.totpSecret,
        desktopLogin: entry.desktopLogin, attempt }
    }
    return { email: entry.email, password: entry.password, totpSecret: entry.totpSecret }
  },
}

// A desktop request consumes one local record without changing the instance snapshot.
export function desktopGPTLogin(value) {
  let entry = validateLocalRecord(value)
  if ('loginBinding' in entry || 'loginAttempt' in entry || 'desktopLogin' in entry) throw new VaultError('login_request')
  return {
    record: accountSummary(entry),
    vault: {
      async login(_record, signal) {
        const current = entry
        entry = null
        signal.throwIfAborted()
        if (!current) throw new VaultError('login_request')
        return { email: current.email, password: current.password, totpSecret: current.totpSecret }
      },
    },
  }
}
