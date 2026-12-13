import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import { h, render } from 'preact'
import * as hooks from 'preact/hooks'
import { act } from 'preact/test-utils'
import ts from 'typescript'

// Load the actual modules without starting Wails or opening a user vault.
function load(name, imports = {}, window, document) {
  const file = new URL('../src/modules/keypouch/' + name + '.ts', import.meta.url)
  const source = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const exports = {}
  compileFunction(source, ['exports', 'require', 'window', 'document'], { filename: file.pathname })(
    exports, key => imports[key], window, document)
  return exports
}

function watch() {
  const requests = [], updates = [], timers = new Map()
  const window = Object.assign(new EventTarget(), {
    setTimeout(callback, delay) { timers.set(callback, delay); return callback },
    clearTimeout(callback) { timers.delete(callback) },
  })
  const document = Object.assign(new EventTarget(), { hidden: false })
  const bridge = {
    KeyDesktopRunning: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  }
  let dispose
  const { useOpenAntRecords } = load('antRuntime', {
    './desktop': { desktop: () => bridge },
    'preact/hooks': {
      useEffect: effect => { dispose = effect() },
      useState: value => [value, ids => updates.push([...ids])],
    },
  }, window, document)
  useOpenAntRecords(true)
  return {
    requests, updates, dispose, timers,
    emit: name => window.dispatchEvent(new Event(name)),
    hide(hidden) {
      document.hidden = hidden
      document.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

test('a batch of 64 opens shares one scan plus one follow-up and keeps the 3s poll', async () => {
  const { requests, updates, timers, emit, dispose } = watch()
  for (let i = 0; i < 64; i++) emit('key:instance-opened')
  emit('focus')
  assert.equal(requests.length, 1)
  requests[0].resolve([99])
  await settle()
  assert.equal(requests.length, 2)
  assert.equal(timers.size, 0)
  requests[1].resolve([1, 2])
  await settle()
  assert.deepEqual(updates, [[], [1, 2]])
  assert.deepEqual([...timers.values()], [3000])
  const [poll] = timers.keys()
  poll()
  requests[2].resolve([2, 1])
  await settle()
  assert.deepEqual(updates, [[], [1, 2]])
  emit('focus')
  requests[3].resolve([2, 3])
  await settle()
  assert.deepEqual(updates.at(-1), [2, 3])
  dispose()
  assert.equal(timers.size, 0)
})

test('hidden or disposed views do not publish stale scans or keep polling, failures retry', async () => {
  const { requests, timers, updates, emit, hide, dispose } = watch()
  emit('key:instance-opened')
  hide(true)
  requests[0].resolve([1])
  await settle()
  emit('focus')
  assert.equal(requests.length, 1)
  assert.equal(timers.size, 0)
  hide(false)
  requests[1].reject(new Error('unavailable'))
  await settle()
  assert.deepEqual([...timers.values()], [3000])
  emit('focus')
  emit('key:instance-opened')
  dispose()
  requests[2].resolve([2])
  await settle()
  emit('focus')
  hide(false)
  assert.equal(requests.length, 3)
  assert.deepEqual(updates, [[]])
  assert.equal(timers.size, 0)
})

const fields = [
  { id: 1, role: 'subscription', type: 'select' },
  { id: 2, role: 'expiry_date', type: 'date' },
  { id: 3, role: 'key_refreshed', type: 'select' },
]
const row = (id, expiry, plan = 'Pro100', refreshed) => ({
  id, username: 'test' + id, prefix: 'p', fields: { 1: plan, 2: expiry, 3: refreshed, 4: 'private note' },
})
function reminders(rows) {
  const queries = []
  const api = { records: async query => {
    queries.push(query)
    return { total: rows.length, items: rows.slice(query.offset, query.offset + query.limit) }
  } }
  return { queries, ...load('reminders', { './api': { api }, './biz': load('biz') }) }
}

test('reminders use inclusive local dates across New Year, page by raw rows and retain only display data', async () => {
  const { queries, localReminderDay, loadKeyReminders } = reminders([
    row(1, '2026-12-29'), row(2, '2027-01-04'),
    row(3, '2027-01-01', 'Plus'), row(4, '2027-01-02', 'Pro200', '是'),
    row(5, '2027-01-03', 'Pro500'), row(9, '2026-12-30', 'Pro200', '否'),
    row(7, '2026-12-30'), row(8, '2026-12-32'),
  ])
  const day = localReminderDay(new Date(2026, 11, 30, 23, 59))
  assert.equal(day, localReminderDay(new Date(2026, 11, 30, 0, 1)))
  const matches = await loadKeyReminders(fields, day, 2, () => false)
  assert.deepEqual(queries, [0, 2, 4, 6].map(offset => ({
    offset, limit: 2, sort: 'created_at', order: 'asc', expiry_from: '2026-12-30', expiry_to: '2027-01-03',
  })))
  assert.deepEqual(matches, [
    { record: { id: 7, username: 'test7', prefix: 'p' }, date: '2026-12-30' },
    { record: { id: 9, username: 'test9', prefix: 'p' }, date: '2026-12-30' },
    { record: { id: 5, username: 'test5', prefix: 'p' }, date: '2027-01-03' },
  ])
  const nextDay = localReminderDay(new Date(2026, 11, 31))
  const next = await loadKeyReminders(fields, nextDay, 20, () => false)
  assert.deepEqual(next.map(r => r.record.id), [5, 2])
})

test('missing and legacy roles preserve the reminder rules, cancellation stops paging', async () => {
  const { queries, localReminderDay, loadKeyReminders } = reminders([
    row(1, '2028-02-29'), row(2, '2028-02-30'),
  ])
  const day = localReminderDay(new Date(2028, 1, 28))
  for (const schema of [[], fields.slice(1), [fields[0], { ...fields[1], archived: true }]]) {
    assert.deepEqual(await loadKeyReminders(schema, day, 2, () => false), [])
  }
  assert.equal(queries.length, 0)
  const noFlag = fields.slice(0, 2)
  assert.equal((await loadKeyReminders(noFlag, day, 2, () => false)).length, 1)
  assert.equal(queries[0].expiry_to, '2028-03-03')
  assert.equal('key_refreshed' in queries[0], false)
  const legacy = [fields[0], { ...fields[1], type: 'text' }]
  assert.equal((await loadKeyReminders(legacy, day, 2, () => false)).length, 1)
  assert.equal('expiry_from' in queries[1], false)
  assert.deepEqual(await loadKeyReminders(fields, day, 1, () => queries.length === 3), [])
  assert.equal(queries.length, 3)
})

test('joint sync queries reminders once with current fields, failed reads retry without losing the last result', async t => {
  const schemas = [], requests = [], timers = new Set()
  const api = {
    fields: () => new Promise((resolve, reject) => schemas.push({ resolve, reject })),
    records: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  }
  const window = {
    setTimeout(callback) { timers.add(callback); return callback },
    clearTimeout(callback) { timers.delete(callback) },
  }
  const { useKeyFieldsAndReminders } = load('reminders', {
    './api': { api, errMsg: e => e.message }, './biz': load('biz'), 'preact/hooks': hooks,
  }, window)
  // The component renders no nodes. Preact still checks the root's document.
  const previous = globalThis.document
  globalThis.document = {}
  const root = { childNodes: [], ownerDocument: globalThis.document }
  t.after(() => {
    act(() => render(null, root))
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })
  let snapshot
  function Probe(rev) {
    snapshot = useKeyFieldsAndReminders(rev, new Date(2026, 11, 30).getTime(), 200)
    return null
  }
  const refresh = (records, fields) => act(() => render(h(Probe, { records, fields }), root))
  const retry = () => {
    assert.equal(timers.size, 1)
    const [run] = timers
    timers.delete(run)
    run()
  }
  const expiry = '2026-12-31'
  const result = record => ({ total: 1, items: [record] })
  refresh(0, 0)
  schemas[0].reject(new Error('fields unavailable'))
  await act(settle)
  assert.equal(snapshot.fieldsLoaded, false)
  assert.match(snapshot.reminderError, /fields unavailable/)
  assert.equal(requests.length, 0)
  retry()
  schemas[1].resolve(fields)
  await act(settle)
  requests[0].resolve(result(row(1, expiry)))
  await act(settle)
  assert.equal(snapshot.reminders[0].record.id, 1)
  assert.equal(snapshot.reminderError, '')

  refresh(1, 1)
  assert.equal(requests.length, 1, 'old fields triggered an extra request')
  schemas[2].resolve(fields.slice())
  await act(settle)
  assert.equal(requests.length, 2)
  requests[1].reject(new Error('records unavailable'))
  await act(settle)
  assert.match(snapshot.reminderError, /records unavailable/)
  assert.equal(snapshot.reminders[0].record.id, 1)
  retry()
  requests[2].resolve(result(row(2, expiry)))
  await act(settle)
  assert.equal(snapshot.reminders[0].record.id, 2)

  refresh(1, 2)
  refresh(1, 3)
  schemas[4].resolve([fields[0], { ...fields[1], id: 5 }])
  await act(settle)
  schemas[3].resolve(fields)
  await act(settle)
  assert.equal(requests.length, 4, 'stale schema should be ignored')
  requests[3].resolve(result({ ...row(3, ''), fields: { 1: 'Pro500', 5: expiry } }))
  await act(settle)
  assert.equal(snapshot.reminders[0].record.id, 3)
  assert.equal(snapshot.reminderError, '')
  assert.equal(timers.size, 0)
})
