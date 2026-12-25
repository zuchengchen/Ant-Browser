import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('./builtinassets/chatgpt-email-setup/run.js', import.meta.url), 'utf8')
const guard = source.match(/^function requireConfirmedSave\([\s\S]*?^}/m)?.[0]
const decision = source.match(/^  const added = await addPassword\(.*\n[\s\S]*?(?=^})/m)?.[0]
assert.ok(guard && decision, 'missing save confirmation or final decision')
const check = runInNewContext(`(${guard})`)
const committed = { ok: true, localCommitted: true, localSaved: true, pending: true }
const record = { email: 'account@example.test', site: 'https://vault.example.test', recordId: 1, recordUid: 'uid' }
const backupKey = 'antChatGPTEmailSetupPendingAuthenticator:uid'
const anotherBackupKey = 'antChatGPTEmailSetupPendingAuthenticator:other-uid'
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const passwordBackupKey = 'antChatGPTEmailSetupPendingPassword:uid'
const fixturePassword = 'example-password'
const version = 2

function implementationOf(name) {
  const implementation = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'))?.[0]
  assert.ok(implementation, `missing ${name}`)
  return implementation
}

function evaluate(name, local, dependencies = {}, keyFunction = 'authenticatorBackupKey') {
  return runInNewContext(`${implementationOf(keyFunction)} (${implementationOf(name)})`, {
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
  backup = storage(changed ? { [backupKey]: { secret, version, confirmed: true } } : {}), enroll, changePassword } = {}) {
  const events = []
  const writes = []
  const finish = runInNewContext(`(async () => { ${decision} })`, {
    tabId: 1, record: { ...record },
    generatePassword: () => fixturePassword,
    addPassword: changePassword || (async (tabId, password) => ({ tabId, passwordSaved, password: passwordSaved ? password : undefined })),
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
      if (changed) assert.deepEqual(backup.entries[backupKey], { secret, version, confirmed: true })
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

function simulatePasswordChange({ officialConfirmation = true, reply = committed, localConfirmation = true,
  storageWritable = true } = {}) {
  const backup = storage({ [backupKey]: { secret, version, confirmed: true } })
  if (!storageWritable) backup.local.set = async () => { throw Error('fixture storage unavailable') }
  const submitted = []
  const writes = []
  const readbacks = []
  const changePassword = evaluate('addPassword', backup.local, {
    ensureSecurityPage: async (tabId, _record, _say, ready) => {
      const state = { newPasswordForm: true }
      assert(ready(state))
      return { tabId, state }
    },
    localHasPassword: async () => false,
    keepLoaded: async () => {},
    waitLoaded: async () => {},
    waitFor: async (_tabId, action, _arg, _timeout, ready) => {
      if (action === 'securityState') {
        const state = { newPasswordForm: true }
        assert(ready(state))
        return state
      }
      assert.equal(action, 'passwordChangeConfirmed')
      return officialConfirmation
    },
    exec: async (_tabId, action, value) => {
      if (action === 'passwordChangeConfirmed') return false
      assert.equal(action, 'submitNewPassword')
      assert.deepEqual(backup.entries[passwordBackupKey], { password: fixturePassword, version, confirmed: false })
      submitted.push(value)
      return 'submitted'
    },
    checkLocalWrite: async (current, expected) => {
      assert.deepEqual(current, record)
      if (expected?.password) {
        assert.deepEqual({ ...expected }, { password: fixturePassword })
        assert.deepEqual(backup.entries[passwordBackupKey], { password: fixturePassword, version, confirmed: true })
        readbacks.push(expected.password)
        if (!localConfirmation) throw Error('fixture local confirmation failed')
      }
      return version
    },
    requireConfirmedSave: check,
    notifyAntEmailSetupApplied: async payload => {
      assert.deepEqual(backup.entries[passwordBackupKey], { password: fixturePassword, version, confirmed: true })
      writes.push({ ...payload })
      return reply
    },
  }, 'passwordBackupKey')
  const { events, result } = simulate(reply, {
    backup, changePassword, changed: false,
    enroll: async () => {
      assert.equal(backup.entries[passwordBackupKey], undefined)
      events.push('totp')
      return null
    },
  })
  return { backup, events, submitted, writes, readbacks, result }
}

test('an unavailable password backup prevents submission and later security steps', async () => {
  const { backup, events, submitted, writes, result } = simulatePasswordChange({ storageWritable: false })
  await assert.rejects(result)
  assert.equal(backup.entries[passwordBackupKey], undefined)
  assert.deepEqual(submitted, [])
  assert.deepEqual(writes, [])
  assert(!events.includes('totp') && !events.includes('cleanup'))
})

test('an unconfirmed official password change keeps the candidate and stops later security steps', async () => {
  const { backup, events, submitted, writes, result } = simulatePasswordChange({ officialConfirmation: false })
  await assert.rejects(result, /密码/)
  assert.deepEqual(submitted, [fixturePassword])
  assert.deepEqual(backup.entries[passwordBackupKey], { password: fixturePassword, version, confirmed: false })
  assert.deepEqual(writes, [])
  assert(!events.includes('totp') && !events.includes('cleanup'))
})

test('an incomplete password receipt or readback keeps the confirmed password for recovery', async () => {
  for (const options of [{ reply: { ...committed, localCommitted: false } }, { localConfirmation: false }]) {
    const { backup, events, writes, readbacks, result } = simulatePasswordChange(options)
    await assert.rejects(result, error => {
      assert(!error.message.includes(fixturePassword))
      return true
    })
    assert.deepEqual(backup.entries[passwordBackupKey], { password: fixturePassword, version, confirmed: true })
    assert.deepEqual(writes, [{ ...record, version, password: fixturePassword }])
    assert.deepEqual(readbacks, options.localConfirmation === false ? [fixturePassword] : [])
    assert(!events.includes('totp') && !events.includes('cleanup'))
  }
})

test('an exact password readback clears only the password backup before later security steps', async () => {
  const { backup, events, submitted, writes, readbacks, result } = simulatePasswordChange()
  await result
  assert.deepEqual(submitted, [fixturePassword])
  assert.deepEqual(writes, [{ ...record, version, password: fixturePassword }])
  assert.deepEqual(readbacks, [fixturePassword])
  assert.deepEqual(backup.entries, { [backupKey]: { secret, version, confirmed: true } })
  assert.deepEqual(events.slice(-4), ['totp', 'local-check', 'cleanup', 'done'])
})

test('a restart retries a confirmed password only at its original revision', async () => {
  const candidate = { password: fixturePassword, version, confirmed: true }
  const { entries, local } = storage({ [passwordBackupKey]: candidate })
  const events = []
  const verify = evaluate('checkPasswordBackup', local, {
    checkLocalWrite: async (current, expected) => {
      assert.equal(current, record)
      assert.deepEqual({ ...expected }, { password: fixturePassword })
      assert.deepEqual(entries[passwordBackupKey], candidate)
      events.push('readback')
      if (events.length === 1) throw Error('fixture has not written the candidate')
      return version + 1
    },
    requireConfirmedSave: check,
    notifyAntEmailSetupApplied: async payload => {
      assert.deepEqual({ ...payload }, { ...record, version, password: fixturePassword })
      events.push('retry')
      return committed
    },
  }, 'passwordBackupKey')
  await verify(record)
  assert.deepEqual(events, ['readback', 'retry', 'readback'])
  assert.equal(entries[passwordBackupKey], undefined)
})

test('a restart cannot write an unconfirmed password or discard a rejected retry', async () => {
  for (const confirmed of [false, true]) {
    const candidate = { password: fixturePassword, version, confirmed }
    const { entries, local } = storage({ [passwordBackupKey]: candidate })
    let writes = 0
    const verify = evaluate('checkPasswordBackup', local, {
      checkLocalWrite: async () => { throw Error('fixture has a different local password') },
      requireConfirmedSave: check,
      notifyAntEmailSetupApplied: async () => {
        writes++
        return { ...committed, localCommitted: false }
      },
    }, 'passwordBackupKey')
    await assert.rejects(verify(record), /密码/)
    assert.equal(writes, Number(confirmed))
    assert.deepEqual(entries[passwordBackupKey], candidate)
  }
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
  const { backup, events, result } = simulate(committed, { conflicted: true })
  await assert.rejects(result, /binding changed/)
  assert.deepEqual(events, ['sync', 'receipt', 'local-check'])
  assert.deepEqual(backup.entries[backupKey], { secret, version, confirmed: true })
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
