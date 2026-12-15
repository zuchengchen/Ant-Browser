import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const popup = await readFile(new URL('./builtinassets/iso-pro/popup.js', import.meta.url), 'utf8')

async function popupWithStorage(failure) {
  const calls = []
  const elements = new Map()
  function element(id) {
    if (!elements.has(id)) elements.set(id, { addEventListener(name, listener) { this[name] = listener } })
    return elements.get(id)
  }
  const fail = kind => {
    calls.push(kind)
    if (kind === failure) throw new Error('simulated error')
  }
  const storage = name => ({ get: async defaults => defaults, clear: async () => fail(name) })
  const request = (result, event) => {
    const req = { result, error: new Error('simulated IndexedDB error') }
    queueMicrotask(() => req[event]())
    return req
  }
  const db = {
    close() {},
    transaction(_name, mode) {
      if (mode === 'readonly') return { objectStore: () => ({ get: () => request(0, 'onsuccess') }) }
      const tx = {
        objectStore: () => ({
          clear() {
            fail('write')
            queueMicrotask(() => {
              calls.push('transaction')
              if (failure === 'abort') tx.onabort()
              else if (failure === 'error') tx.onerror()
              else tx.oncomplete()
            })
          },
        }),
      }
      return tx
    },
  }
  vm.runInNewContext(popup, {
    document: { getElementById: element },
    chrome: { runtime: { getManifest: () => ({ version: 'test' }) }, storage: { local: storage('local'), sync: storage('sync') } },
    localStorage: { clear: () => fail('localStorage'), getItem: () => null },
    indexedDB: { open() {
      calls.push('open')
      return request(db, failure === 'open' ? 'onerror' : 'onsuccess')
    } },
  })
  await new Promise(resolve => setImmediate(resolve))
  calls.length = 0
  await element('reset').click()
  assert.equal(element('reset').disabled, false)
  return { status: element('status'), calls }
}

test('reset shows success only after the transaction commits and all other stores clear', async () => {
  const { status, calls } = await popupWithStorage()
  assert.deepEqual(calls, ['open', 'write', 'transaction', 'local', 'sync', 'localStorage', 'open'])
  assert.equal(status.className, 'ok')
  assert.match(status.textContent, /已清空/)
})

for (const failure of ['open', 'write', 'error', 'abort', 'local', 'sync', 'localStorage']) {
  test('reset reports incomplete clearing on ' + failure, async () => {
    const { status, calls } = await popupWithStorage(failure)
    assert.ok(calls.includes(['error', 'abort'].includes(failure) ? 'transaction' : failure))
    assert.equal(status.className, 'bad')
    assert.match(status.textContent, /清空失败/)
    assert.doesNotMatch(status.textContent, /已清空/)
  })
}
