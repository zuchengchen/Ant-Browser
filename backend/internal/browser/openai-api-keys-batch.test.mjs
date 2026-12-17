import assert from 'node:assert/strict'
import test from 'node:test'

let localValues = {}
const sessionValues = {}
const steps = []
const cleared = Promise.withResolvers()
globalThis.chrome = {
  storage: {
    local: {
      get: async () => structuredClone(localValues),
      set: async values => { Object.assign(localValues, structuredClone(values)) },
    },
    session: {
      get: async () => structuredClone(sessionValues),
      set: async values => { Object.assign(sessionValues, structuredClone(values)) },
    },
  },
  alarms: { get: async () => ({}), clear: async () => cleared.resolve() },
  tabs: { get: async id => ({ id, url: 'https://platform.openai.com/api-keys', status: 'complete' }) },
  scripting: {
    executeScript: async ({ args }) => {
      steps.push(args)
      return [{ result: { key: 'fixture-earlier' } }]
    },
  },
}

const { batchStorageKey, command, defaultTargetCount, normalizeBatch, readBatch, showPlatform, wakeBatch } =
  await import('./builtinassets/openai-api-keys/batch.js')

test('legacy storage preserves an empty active batch and its recovery state', () => {
  assert.deepEqual(normalizeBatch(undefined).batches, [])
  assert.deepEqual(normalizeBatch({ keys: [], offset: 0, active: false }).batches, [])
  const recovery = {
    active: true, paused: true, pending: 'fixture-pending', tabId: 17, retryAt: 123,
    retryCount: 3, reload: true, error: 'fixture pause',
  }
  const state = normalizeBatch({ keys: [], offset: 0, ...recovery })
  assert.deepEqual(state, {
    ...recovery, batches: [{ id: 'legacy-latest', createdAt: null, targetCount: defaultTargetCount, keys: [] }],
  })
  assert.deepEqual(normalizeBatch(state), state)
})

test('a legacy batch ended before its first key keeps its chosen quantity', () => {
  const firstBatch = normalizeBatch({ keys: [], offset: 0, active: false, targetCount: 10 })
  assert.equal(firstBatch.active, false)
  assert.deepEqual(firstBatch.batches, [{ id: 'legacy-latest', createdAt: null, targetCount: 10, keys: [] }])
  const endedBeforeFirstKey = normalizeBatch({ keys: ['fixture-history'], offset: 1, targetCount: 2 })
  assert.deepEqual(endedBeforeFirstKey.batches, [
    { id: 'legacy-history', createdAt: null, targetCount: null, keys: ['fixture-history'] },
    { id: 'legacy-latest', createdAt: null, targetCount: 2, keys: [] },
  ])
})

test('the worker migrates an unresolved batch once and rejects a key from earlier history', async () => {
  const pending = 'fixture-submission'
  const old = { keys: ['fixture-earlier', 'fixture-latest'], offset: 1, targetCount: 2, active: true, pending, tabId: 17 }
  localValues = { [batchStorageKey]: old }
  const migrated = await readBatch()
  assert.deepEqual(localValues[batchStorageKey], old, 'opening results must leave worker-owned storage alone')
  assert.deepEqual(migrated.batches, [
    { id: 'legacy-history', createdAt: null, targetCount: null, keys: ['fixture-earlier'] },
    { id: 'legacy-latest', createdAt: null, targetCount: 2, keys: ['fixture-latest'] },
  ])
  wakeBatch()
  await cleared.promise
  assert.deepEqual(steps, [['read', pending]])
  const paused = await readBatch()
  assert.equal(paused.active, true)
  assert.equal(paused.paused, true)
  assert.equal(paused.pending, pending)
  assert.deepEqual(paused.batches, migrated.batches)
  assert.deepEqual(localValues[batchStorageKey], paused, 'persisted storage must contain only the new layout')
  await command('finish')

  const before = Date.now()
  for (const count of [1, 2]) {
    // Enqueue an explicit finish immediately so these real commands never open a platform tab.
    const tab = count === 1 ? null : { windowId: 42 }
    const results = await Promise.all([command('start', tab, count), command('finish')])
    assert.deepEqual(results, [{}, {}])
    assert.deepEqual(sessionValues, { openaiApiKeysWindow: tab?.windowId ?? -1 })
  }
  const ended = await readBatch()
  assert.equal(ended.active, false)
  assert.equal(ended.pending, null)
  assert.deepEqual(ended.batches.slice(0, 2), migrated.batches)
  assert.deepEqual(ended.batches.slice(2).map(batch => batch.targetCount), [1, 2])
  assert.equal(new Set(ended.batches.map(batch => batch.id)).size, 4)
  for (const batch of ended.batches.slice(2)) {
    assert.ok(batch.createdAt >= before && batch.createdAt <= Date.now())
    assert.deepEqual(batch.keys, [])
  }
  assert.deepEqual(steps, [['read', pending]])
})

test('a restart without a normal window pauses the batch without opening Chrome', async t => {
  const retryDone = Promise.withResolvers()
  t.mock.method(chrome.alarms, 'clear', async () => {
    if ((await readBatch()).paused) retryDone.resolve()
  })
  const create = t.mock.fn()
  chrome.tabs.create = create
  chrome.windows = { getAll: async ({ windowTypes }) => {
    assert.deepEqual(windowTypes, ['normal'])
    return [{ id: 9, incognito: true }]
  } }
  t.after(() => {
    delete chrome.tabs.create
    delete chrome.windows
  })
  assert.deepEqual(await command('start', { windowId: 42 }, 1), {})
  await retryDone.promise
  const paused = await readBatch()
  assert.equal(create.mock.calls.length, 0)
  assert.equal(paused.active, true)
  assert.equal(paused.paused, true)
  assert.match(paused.error, /没有可用的浏览器窗口/)
  await command('finish')
})

test('explicit API Keys progress checks ownership and window before selecting the batch tab', async t => {
  const loggedIn = 'https://platform.openai.com/api-keys'
  const create = t.mock.fn(async () => {})
  chrome.tabs.update = create
  t.after(() => { delete chrome.tabs.update })
  const saved = localValues[batchStorageKey]
  t.after(() => {
    localValues[batchStorageKey] = saved
    delete sessionValues.openaiApiKeysTab
  })
  localValues[batchStorageKey] = { ...saved, active: true, tabId: 42 }
  const source = { windowId: 7, incognito: false }
  assert.equal(await showPlatform(source), false, 'an old numeric tab ID is insufficient')
  sessionValues.openaiApiKeysTab = 42
  let target = { id: 42, windowId: 9, incognito: false, url: loggedIn }
  t.mock.method(chrome.tabs, 'get', async () => target)
  assert.equal(await showPlatform(source), false)
  target = { ...target, windowId: 7, url: 'https://example.test/' }
  assert.equal(await showPlatform(source), false)
  target = { ...target, url: loggedIn }
  assert.equal(await showPlatform(source), true)
  assert.deepEqual(create.mock.calls.map(call => call.arguments), [[42, { active: true }]])
})
