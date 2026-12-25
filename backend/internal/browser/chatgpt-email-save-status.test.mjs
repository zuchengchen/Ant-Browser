import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('./builtinassets/chatgpt-email-setup/run.js', import.meta.url), 'utf8')
const guard = source.match(/^function requireConfirmedSave\([\s\S]*?^}/m)?.[0]
const decision = source.match(/^  const authenticator = await addAuthenticator\(.*\n[\s\S]*?(?=^})/m)?.[0]
assert.ok(guard && decision, 'missing save confirmation or final decision')
const check = runInNewContext(`(${guard})`)
const committed = { ok: true, localCommitted: true, localSaved: true, pending: true }
const record = { email: 'account@example.test', site: 'https://vault.example.test', recordId: 1, recordUid: 'uid' }
const backupKey = 'antChatGPTEmailSetupPendingAuthenticator:uid'
const anotherBackupKey = 'antChatGPTEmailSetupPendingAuthenticator:other-uid'
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const version = 2

function implementationOf(name) {
  const implementation = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'))?.[0]
  assert.ok(implementation, `missing ${name}`)
  return implementation
}

function evaluate(name, local, dependencies = {}) {
  return runInNewContext(`${implementationOf('authenticatorBackupKey')} (${implementationOf(name)})`, {
    chrome: { storage: { local }, tabs: { get: async () => ({ windowId: 1 }) } },
    ...dependencies,
  })
}

function storage(initial = {}) {
  const entries = { ...initial }
  const local = {
    get: async key => ({ [key]: entries[key] }),
    set: async values => {
      for (const [key, value] of Object.entries(values)) entries[key] = { ...value }
    },
    remove: async key => { delete entries[key] },
  }
  return { entries, local }
}

function simulate(reply, { changed = true, passwordSaved = false, conflicted = false,
  backup = storage(changed ? { [backupKey]: { secret, version, confirmed: true } } : {}), enroll } = {}) {
  const events = []
  const writes = []
  const finish = runInNewContext(`(async () => { ${decision} })`, {
    tabId: 1, record,
    added: { passwordSaved, password: passwordSaved ? 'example-password' : undefined },
    addAuthenticator: enroll || (async () => changed ? { secret, version, tabId: 2 } : null),
    authenticatorBackupKey: runInNewContext(`(${implementationOf('authenticatorBackupKey')})`),
    chrome: { storage: { local: backup.local } },
    requireConfirmedSave: check,
    notifyAntEmailSetupApplied: async payload => {
      assert.deepEqual(backup.entries[backupKey], { secret, version, confirmed: true })
      events.push('receipt')
      writes.push(payload)
      return reply
    },
    checkLocalWrite: async () => {
      events.push('local-check')
      if (conflicted) throw Error('binding changed')
    },
    logoutOtherSessionsAndApps: async () => { events.push('cleanup') },
    say: step => events.push(step),
  })
  return { events, writes, backup, result: finish() }
}

function simulateEnrollment({ alreadyEnabled = false, confirmed = true, backup = storage() } = {}) {
  let reads = 0
  const submitted = []
  const enroll = evaluate('addAuthenticator', backup.local, {
    ensureSecurityPage: async (tabId, _record, _say, ready) => {
      if (++reads === 2 && !confirmed) throw Error('authenticator readback failed')
      const state = reads === 1 && !alreadyEnabled ? { canEnable2FA: true } : { has2FA: true }
      assert(ready(state))
      return { tabId, state }
    },
    keepLoaded: async () => {},
    totpSetupTab: async () => 2,
    hasEmailVerification: async () => false,
    resolveTotpSecret: async () => '',
    revealAuthenticatorSecret: async () => secret,
    authenticatorCode: async () => ({ value: '123456' }),
    checkLocalWrite: async () => version,
    sleep: async () => {},
    exec: async (_tabId, action, value) => {
      if (action === 'loginState') return ''
      if (action === 'sessionExpired') return false
      if (action !== 'submitTOTP') return true
      assert.deepEqual(backup.entries[backupKey], { secret, version, confirmed: false })
      submitted.push(value)
      return 'submitted'
    },
  })
  return { backup, enroll, submitted }
}

test('the password step requires an official readback and its own local receipt', () => {
  const passwordStep = source.match(/^async function addPassword\([\s\S]*?^}/m)?.[0]
  assert.match(passwordStep, /const confirmed = await waitFor.*passwordChangeConfirmed/)
  assert.match(passwordStep, /const passwordApplied = await notifyAntEmailSetupApplied\([\s\S]*?\}\)\s+requireConfirmedSave\(passwordApplied, '密码'\)/)
})

test('unconfirmed writes preserve sessions and grants without exposing the raw error', async () => {
  const detail = 'private-fixture-detail'
  for (const reply of [
    undefined, null, {}, { ok: true }, { ok: false, updated: true },
    { ok: true, pending: true }, { ok: true, error: detail },
    { ...committed, localCommitted: false }, { ...committed, error: detail },
    { ...committed, pending: undefined }, { ...committed, localSaved: false },
    { ok: true, localSaved: true, updated: true }, { ok: true, skipped: 'current' },
    { ok: false, bindingRequired: true },
  ]) {
    const safeFailure = error => {
      assert.match(error.message, /已停止.*保留当前登录/)
      assert.doesNotMatch(error.message, /private-fixture-detail|已同步到 KeyPouch/)
      return true
    }
    assert.throws(() => check(reply, '密码'), safeFailure)
    const { events, backup, result } = simulate(reply)
    await assert.rejects(result, safeFailure)
    assert.deepEqual(events, ['sync', 'receipt'])
    assert.deepEqual(backup.entries[backupKey], { secret, version, confirmed: true })
  }
})

test('a run with no new write preserves other sessions and app grants', async () => {
  const { events, result } = simulate(undefined, { changed: false })
  await result
  assert.deepEqual(events, ['done'])
})

test('a local commit permits cleanup while sync is pending', async () => {
  for (const pending of [true, false]) {
    const reply = { ...committed, pending }
    assert.doesNotThrow(() => check(reply, '密码'))
    const { events, writes, backup, result } = simulate(reply, { passwordSaved: true })
    await result
    assert.deepEqual(writes.map(write => Object.keys(write).sort()), [['email', 'recordId', 'recordUid', 'site', 'totpSecret', 'version']])
    assert.deepEqual(events, ['sync', 'receipt', 'local-check', 'cleanup', 'done'])
    assert.equal(backup.entries[backupKey], undefined)
  }
  const passwordOnly = simulate(undefined, { changed: false, passwordSaved: true })
  await passwordOnly.result
  assert.deepEqual(passwordOnly.events, ['local-check', 'cleanup', 'done'])
})

test('a known conflict after a local commit stops before cleanup', async () => {
  const { events, result } = simulate(committed, { conflicted: true })
  await assert.rejects(result, /binding changed/)
  assert.deepEqual(events, ['sync', 'receipt', 'local-check'])
})

test('the seed is staged before the verification code and kept if official readback fails', async () => {
  const { backup, enroll, submitted } = simulateEnrollment({ confirmed: false })
  const { writes, events, result } = simulate(committed, { backup, enroll })
  await assert.rejects(result, /authenticator readback failed/)
  assert.deepEqual(submitted, ['123456'])
  assert.deepEqual(backup.entries[backupKey], { secret, version, confirmed: false })
  assert.deepEqual(writes, [])
  assert.deepEqual(events, ['totp', 'totp'])
})

test('a successful enrollment clears only its own staged seed after local confirmation', async () => {
  const otherSeed = { secret: 'OTHER-EXAMPLE', version: 3, confirmed: false }
  const initial = storage({ [anotherBackupKey]: otherSeed })
  const { backup, enroll, submitted } = simulateEnrollment({ backup: initial })
  await simulate(committed, { backup, enroll }).result
  assert.deepEqual(submitted, ['123456'])
  assert.deepEqual(backup.entries, { [anotherBackupKey]: otherSeed })
})

test('an enabled authenticator without a local seed blocks cleanup even after a password save', async () => {
  const { backup, enroll, submitted } = simulateEnrollment({ alreadyEnabled: true })
  const { events, writes, result } = simulate(committed, { backup, enroll, passwordSaved: true })
  await assert.rejects(result, /2FA|种子/)
  assert.deepEqual(submitted, [])
  assert.deepEqual(writes, [])
  assert.deepEqual(events, ['totp'])
})

test('a retained seed is removed only if an exact local readback succeeds', async () => {
  for (const stored of [false, true]) {
    const backup = { secret, version, confirmed: true }
    const { entries, local } = storage({ [backupKey]: backup })
    const verify = evaluate('checkAuthenticatorBackup', local, {
      checkLocalWrite: async (current, expected) => {
        assert.equal(current, record)
        assert.deepEqual({ ...expected }, { totpSecret: secret })
        if (!stored) throw Error('fixture not yet committed')
        return version
      },
    })
    if (stored) {
      await verify(record)
      assert.equal(entries[backupKey], undefined)
    } else {
      await assert.rejects(verify(record), /2FA|种子/)
      assert.deepEqual(entries[backupKey], backup)
    }
  }
})
