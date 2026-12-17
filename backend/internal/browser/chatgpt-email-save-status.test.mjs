import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('./builtinassets/chatgpt-email-setup/run.js', import.meta.url), 'utf8')
const guard = source.match(/^function requireConfirmedSave\([\s\S]*?^}/m)?.[0]
const decision = source.match(/^  const authenticator = await addAuthenticator\(.*\n([\s\S]*?)^}/m)?.[1]
assert.ok(guard && decision, 'missing save confirmation or final decision')
const check = runInNewContext(`(${guard})`)
const committed = { ok: true, localCommitted: true, localSaved: true, pending: true }

function simulate(reply, { changed = true, passwordSaved = false, conflicted = false } = {}) {
  const events = []
  const writes = []
  const finish = runInNewContext(`(async () => { ${decision} })`, {
    tabId: 1, record: { recordUid: 'uid' },
    added: { passwordSaved, password: passwordSaved ? 'example-password' : undefined },
    authenticator: changed ? { secret: 'example-secret', version: 2, tabId: 2 } : null,
    requireConfirmedSave: check,
    notifyAntEmailSetupApplied: async payload => { events.push('receipt'); writes.push(payload); return reply },
    checkLocalWrite: async () => {
      events.push('local-check')
      if (conflicted) throw Error('binding changed')
    },
    logoutOtherSessionsAndApps: async () => { events.push('cleanup') },
    say: step => events.push(step),
  })
  return { events, writes, result: finish() }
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
    const { events, result } = simulate(reply)
    await assert.rejects(result, safeFailure)
    assert.deepEqual(events, ['sync', 'receipt'])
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
    const { events, writes, result } = simulate(reply, { passwordSaved: true })
    await result
    assert.deepEqual(writes.map(write => Object.keys(write).sort()), [['email', 'recordId', 'recordUid', 'site', 'totpSecret', 'version']])
    assert.deepEqual(events, ['sync', 'receipt', 'local-check', 'cleanup', 'done'])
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
