import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// Evaluate only the receipt check and the final decision. No extension modules,
// login code, browser APIs or real session operations run in these tests.
const source = await readFile(new URL('./builtinassets/chatgpt-email-setup/run.js', import.meta.url), 'utf8')
const guard = source.match(/^function requireConfirmedSave\([\s\S]*?^}/m)?.[0]
const decision = source.match(/^  const totpSecret = await addAuthenticator\(.*\n([\s\S]*?)^}/m)?.[1]
assert.ok(guard && decision, 'missing save confirmation or final decision')
const check = runInNewContext(`(${guard})`)

function simulate(reply, { changed = true, passwordSaved = false } = {}) {
  const events = []
  const writes = []
  const finish = runInNewContext(`(async () => { ${decision} })`, {
    tabId: 1, record: {}, added: { passwordSaved }, totpSecret: changed,
    requireConfirmedSave: check,
    notifyAntEmailSetupApplied: async payload => { events.push('receipt'); writes.push(payload); return reply },
    logoutOtherSessionsAndApps: async () => { events.push('cleanup') },
    say: step => events.push(step),
  })
  return { events, writes, result: finish() }
}

test('the password step checks its own receipt before reporting success', () => {
  const passwordStep = source.match(/^async function addPassword\([\s\S]*?^}/m)?.[0]
  assert.match(passwordStep, /const passwordApplied = await notifyAntEmailSetupApplied\([^;]*?\}\)\s+requireConfirmedSave\(passwordApplied, '密码'\)/)
})

test('unconfirmed writes preserve sessions and grants without exposing the raw error', async () => {
  const detail = 'private-fixture-detail'
  for (const reply of [
    undefined, null, {}, { ok: true }, { ok: false, updated: true },
    { ok: true, pending: true }, { ok: true, error: detail },
    { ok: true, localSaved: true }, { ok: true, localSaved: true, error: detail },
    { ok: true, secretsError: 'local-protocol' }, { ok: true, skipped: 'unknown' },
    { ok: true, updated: true, skipped: 'current' }, { ok: true, updated: true, pending: true },
    { ok: true, updated: true, secretsError: detail }, { ok: true, skipped: 'current', error: detail },
  ]) {
    const safeFailure = error => {
      assert.match(error.message, /已停止|保留当前登录/)
      assert.doesNotMatch(error.message, /private-fixture-detail|local-protocol|已同步到 KeyPouch/)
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
  await assert.rejects(result, /没有新的保存回执/)
  assert.deepEqual(events, ['sync'])
})

test('a local account-list receipt still pending sync preserves sessions and grants', async () => {
  const reply = { ok: true, localSaved: true, pending: true, error: 'private-fixture-detail' }
  assert.throws(() => check(reply, '密码'), /密码已保存到本机账号列表.*仍待同步.*已停止/)
  const { events, result } = simulate(reply, { passwordSaved: true })
  await assert.rejects(result, error => {
    assert.match(error.message, /^2FA已保存到本机账号列表.*仍待同步.*未退出其他会话/)
    assert.doesNotMatch(error.message, /已确认|实例缓存|private-fixture-detail/)
    return true
  })
  assert.deepEqual(events, ['sync', 'receipt'])
})

test('an earlier confirmed password is never sent again with a later 2FA update', async () => {
  const reply = { ok: true, localSaved: true, updated: true, pending: false, error: '' }
  const { events, writes, result } = simulate(reply, { passwordSaved: true })
  await result
  assert.deepEqual(writes.map(write => Object.keys(write).sort()), [['email', 'recordId', 'site', 'totpSecret']])
  assert.deepEqual(events, ['sync', 'receipt', 'cleanup', 'done'])
  const passwordOnly = simulate(undefined, { changed: false, passwordSaved: true })
  await passwordOnly.result
  assert.deepEqual(passwordOnly.events, ['cleanup', 'done'])
})

test('a conflict distinguishes local persistence from a confirmed record update', async () => {
  const { events, result } = simulate({ ok: true, pending: true, error: 'KeyPouch 返回 HTTP 409' })
  await assert.rejects(result, /Ant 实例缓存.*记录仍待同步.*HTTP 409.*未退出其他会话/)
  assert.deepEqual(events, ['sync', 'receipt'])
})

test('only an affirmative update or current-record receipt permits completion', async () => {
  for (const reply of [{ ok: true, updated: true }, { ok: true, skipped: 'current' }]) {
    assert.doesNotThrow(() => check(reply, '密码'))
    const { events, result } = simulate(reply)
    await result
    assert.deepEqual(events, ['sync', 'receipt', 'cleanup', 'done'])
  }
})
