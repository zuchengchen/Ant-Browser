import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { isChatGPTTab } from './builtinassets/chatgpt-email-setup/run.js'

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
const stagedPassword = 'example-staged-password'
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
  backup = storage(changed ? { [backupKey]: { secret, version, confirmed: true } } : {}), enroll, changePassword,
  pendingPassword } = {}) {
  const events = []
  const writes = []
  const finish = runInNewContext(`(async () => { ${decision} })`, {
    tabId: 1, record: { ...record }, pendingPassword,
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

function simulatePasswordChange({ officialConfirmation = true, officialErrorAfterSubmit = false, reply = committed, localConfirmation = true,
  storageWritable = true, pendingPassword, officialState = { newPasswordForm: true } } = {}) {
  const backup = storage({ [backupKey]: { secret, version, confirmed: true } })
  if (pendingPassword) backup.entries[passwordBackupKey] = pendingPassword
  if (!storageWritable) backup.local.set = async () => { throw Error('fixture storage unavailable') }
  const expectedPassword = pendingPassword?.password || fixturePassword
  const entryClicks = []
  const securityReads = []
  const submitted = []
  const writes = []
  const readbacks = []
  const changePassword = evaluate('addPassword', backup.local, {
    ensureSecurityPage: async (tabId, _record, _say, ready) => {
      securityReads.push(tabId)
      assert(ready(officialState))
      return { tabId, state: officialState }
    },
    localHasPassword: async () => false,
    keepLoaded: async () => {},
    waitLoaded: async () => {},
    passwordChangeBlocked: async () => false,
    hasEmailVerification: async () => false,
    workTabs: async () => [{ id: 2, url: 'https://auth.openai.com/new-password' }],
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
      if (action === 'clickAddPassword') {
        entryClicks.push(value)
        return true
      }
      if (action === 'passwordChangeConfirmed') return false
      if (action === 'authError') return officialErrorAfterSubmit && submitted.length > 0
      assert.equal(action, 'submitNewPassword')
      assert.deepEqual(backup.entries[passwordBackupKey], { password: expectedPassword, version, confirmed: false })
      submitted.push(value)
      return 'submitted'
    },
    checkLocalWrite: async (current, expected) => {
      assert.deepEqual(current, record)
      if (expected?.password) {
        assert.deepEqual({ ...expected }, { password: expectedPassword })
        assert.deepEqual(backup.entries[passwordBackupKey], { password: expectedPassword, version, confirmed: true })
        readbacks.push(expected.password)
        if (!localConfirmation) throw Error('fixture local confirmation failed')
      }
      return version
    },
    requireConfirmedSave: check,
    notifyAntEmailSetupApplied: async payload => {
      assert.deepEqual(backup.entries[passwordBackupKey], { password: expectedPassword, version, confirmed: true })
      writes.push({ ...payload })
      return reply
    },
  }, 'passwordBackupKey')
  const { events, result } = simulate(reply, {
    backup, changePassword, pendingPassword, changed: false,
    enroll: async () => {
      assert.equal(backup.entries[passwordBackupKey], undefined)
      events.push('totp')
      return null
    },
  })
  return { backup, events, entryClicks, securityReads, submitted, writes, readbacks, result }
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
  const current = { ...record }
  const events = []
  const verify = evaluate('checkPasswordBackup', local, {
    checkLocalWrite: async (account, expected) => {
      assert.equal(account, current)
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
  await verify(current)
  assert.deepEqual(events, ['readback', 'retry', 'readback'])
  assert.equal(current.hasPassword, true)
  assert.equal(entries[passwordBackupKey], undefined)
})

test('a restart keeps an unconfirmed candidate for official verification without writing to Ant', async () => {
  const candidate = { password: stagedPassword, version, confirmed: false }
  const { entries, local } = storage({ [passwordBackupKey]: candidate })
  const verify = evaluate('checkPasswordBackup', local, {
    checkLocalWrite: async (_record, expected) => {
      assert.deepEqual({ ...expected }, { password: stagedPassword })
      throw Error('fixture has a different local password')
    },
    notifyAntEmailSetupApplied: async () => assert.fail('unconfirmed candidate was written to Ant'),
  }, 'passwordBackupKey')
  assert.deepEqual({ ...await verify(record) }, candidate)
  assert.deepEqual(entries[passwordBackupKey], candidate)
})

test('a malformed pending candidate cannot be resumed and stays available for review', async () => {
  const candidate = { password: stagedPassword, version: 0, confirmed: false }
  const { entries, local } = storage({ [passwordBackupKey]: candidate })
  const verify = evaluate('checkPasswordBackup', local, {
    checkLocalWrite: async () => { throw Error('fixture has a different local password') },
    notifyAntEmailSetupApplied: async () => assert.fail('malformed candidate was written to Ant'),
  }, 'passwordBackupKey')
  await assert.rejects(verify(record), /密码/)
  assert.deepEqual(entries[passwordBackupKey], candidate)
})

function passwordLogin(outcome) {
  const taskTab = 29
  const chatOrigin = 'https://chatgpt.com'
  const authURL = 'https://auth.openai.com/log-in/password'
  let navigation = 0
  const url = () => navigation === 0 ? authURL : chatOrigin + '/'
  const actions = []
  const login = runInNewContext(`(${implementationOf('loginFromPasswordTab')})`, {
    URL, chatOrigin, isChatGPTTab,
    chrome: { tabs: { async get(id) {
      assert.equal(id, taskTab)
      return { id, url: url(), status: navigation === 1 ? 'loading' : 'complete',
        pendingUrl: navigation === 2 ? chatOrigin + '/auth/login' : undefined }
    } } },
    keepLoaded: async id => assert.equal(id, taskTab),
    exec: async (id, action, arg) => {
      assert.equal(id, taskTab)
      actions.push(action)
      if (action === 'submitPendingLoginPassword') {
        assert.deepEqual({ ...arg }, { email: record.email, password: stagedPassword })
        assert.equal(url(), authURL)
        return 'submitted'
      }
      if (action === 'loginState') {
        if (url() === chatOrigin + '/') return 'unknown'
        return ['rejected', 'signed-in'].includes(outcome) ? 'password' : outcome
      }
      if (action === 'pendingLoginOutcome') return outcome === 'rejected' ? 'rejected' : 'unknown'
      assert.equal(action, 'loggedInChatGPT')
      assert.equal(navigation, 3)
      return true
    },
    sleep: async () => {
      assert.equal(outcome, 'signed-in')
      assert(navigation < 3)
      navigation++
    },
    waitForLoginNext: async () => assert.fail('a submitted password cannot fall through to an email code'),
  })
  const candidate = { password: stagedPassword, version, confirmed: false }
  return { taskTab, actions, result: login(7, taskTab, record.email, () => {}, candidate) }
}

test('a submitted candidate is accepted only after its task tab signs in to ChatGPT', async () => {
  const { taskTab, actions, result } = passwordLogin('signed-in')
  assert.deepEqual({ ...await result }, { passwordVerifiedTabId: taskTab })
  assert.deepEqual(actions, ['submitPendingLoginPassword',
    'loginState', 'pendingLoginOutcome', 'loginState', 'pendingLoginOutcome', 'loginState', 'pendingLoginOutcome',
    'loginState', 'loggedInChatGPT'])
})

test('a submitted candidate that is rejected or challenged never falls through to an email code', async () => {
  for (const outcome of ['rejected', 'totp', 'email-code', 'manual']) {
    const { taskTab, actions, result } = passwordLogin(outcome)
    await assert.rejects(result, error => {
      assert.match(error.message, /暂存记录已保留/)
      assert(!error.message.includes(stagedPassword))
      assert.equal(error.tabId, taskTab)
      return true
    })
    assert.deepEqual(actions, outcome === 'rejected'
      ? ['submitPendingLoginPassword', 'loginState', 'pendingLoginOutcome']
      : ['submitPendingLoginPassword', 'loginState'])
  }
})

test('a restart keeps a confirmed candidate when Ant rejects the retry', async () => {
  const candidate = { password: fixturePassword, version, confirmed: true }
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
  assert.equal(writes, 1)
  assert.deepEqual(entries[passwordBackupKey], candidate)
})

test('a restart reuses its original password candidate when official security still offers Add', async () => {
  const candidate = { password: stagedPassword, version, confirmed: false }
  const { backup, events, entryClicks, submitted, writes, readbacks, result } = simulatePasswordChange({
    pendingPassword: candidate, officialState: { canAddPassword: true, hasPassword: false },
  })
  await result
  assert.deepEqual(entryClicks, ['add'])
  assert.deepEqual(submitted, [stagedPassword])
  assert.deepEqual(writes, [{ ...record, version, password: stagedPassword }])
  assert.deepEqual(readbacks, [stagedPassword])
  assert.equal(backup.entries[passwordBackupKey], undefined)
  assert.deepEqual(events.slice(-4), ['totp', 'local-check', 'cleanup', 'done'])
})

test('an ambiguous password state preserves the candidate and stops before another official write', async () => {
  const candidate = { password: stagedPassword, version, confirmed: false }
  const { backup, events, entryClicks, submitted, writes, result } = simulatePasswordChange({
    pendingPassword: candidate, officialState: { canChangePassword: true, hasPassword: true },
  })
  await assert.rejects(result, error => {
    assert.match(error.message, /密码/)
    assert(!error.message.includes(stagedPassword))
    assert.equal(error.tabId, 1)
    return true
  })
  assert.deepEqual(backup.entries[passwordBackupKey], candidate)
  assert.deepEqual(entryClicks, [])
  assert.deepEqual(submitted, [])
  assert.deepEqual(writes, [])
  assert(!events.includes('totp') && !events.includes('cleanup'))
})

test('an official error after resubmission keeps the candidate and stops before password readback', async () => {
  const candidate = { password: stagedPassword, version, confirmed: false }
  const { backup, events, securityReads, submitted, writes, result } = simulatePasswordChange({
    pendingPassword: candidate, officialState: { canAddPassword: true, hasPassword: false },
    officialConfirmation: false, officialErrorAfterSubmit: true,
  })
  await assert.rejects(result, error => {
    assert.match(error.message, /错误页.*密码已暂存/)
    assert(!error.message.includes(stagedPassword))
    assert.equal(error.tabId, 2)
    return true
  })
  assert.deepEqual(securityReads, [1])
  assert.deepEqual(submitted, [stagedPassword])
  assert.deepEqual(writes, [])
  assert.deepEqual(backup.entries[passwordBackupKey], candidate)
  assert(!events.includes('totp') && !events.includes('cleanup'))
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
