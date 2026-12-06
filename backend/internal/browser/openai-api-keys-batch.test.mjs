import assert from 'node:assert/strict'
import test from 'node:test'

let localValues = {}
const steps = []
const cleared = Promise.withResolvers()
globalThis.chrome = {
  storage: {
    local: {
      get: async () => structuredClone(localValues),
      set: async values => { Object.assign(localValues, structuredClone(values)) },
    },
    session: { get: async () => ({}) },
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

const { batchStorageKey, command, defaultTargetCount, normalizeBatch, readBatch, wakeBatch } =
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
    const results = await Promise.all([command('start', null, count), command('finish')])
    assert.deepEqual(results, [{}, {}])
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
