import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import vm from 'node:vm'
import { localKey, localVault, validateLocalRecord } from '../../backend/internal/browser/builtinassets/keypouch-gpt/local.js'
import { VaultError } from '../../backend/internal/browser/builtinassets/keypouch-gpt/vault.js'

test('desktop handoff and toolbar apply the same record identity checks', () => {
  const entry = { recordId: 17, site: 'https://vault.example.test', email: 'sample@example.test', password: '', totpSecret: '' }
  assert.equal(validateLocalRecord(entry), entry)
  for (const email of ['member@localhost', 'member@[127.0.0.1]']) {
    assert.throws(() => validateLocalRecord({ ...entry, email }), VaultError)
  }
  assert.throws(() => validateLocalRecord({ ...entry, recordId: Number.MAX_SAFE_INTEGER + 1 }), VaultError)
})

const assets = new URL('../../backend/internal/browser/builtinassets/keypouch-gpt/', import.meta.url)
const source = { recordId: 16, site: 'https://key.test', email: 'first@example.test', password: ' fixture ', totpSecret: 'test-only-value' }
const pickerURL = 'chrome-extension://fixture/accounts.html'

function event() {
  const handlers = new Set()
  return {
    addListener(callback) { handlers.add(callback) },
    removeListener(callback) { handlers.delete(callback) },
    emit(...args) { return Promise.all([...handlers].map(callback => callback(...args))) },
  }
}

function replaceGlobal(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original)
    else delete globalThis[key]
  })
}

test('local metadata hides secrets, and each login reads a complete fresh snapshot of the same site and record', async t => {
  let entry = source
  replaceGlobal(t, 'chrome', { storage: { session: { get: async key => ({ [key]: entry }) } } })
  const record = await localVault.account()
  assert.deepEqual(record, { id: 16, site: source.site, email: source.email, hasPassword: true, hasTOTP: true })
  const signal = new AbortController().signal
  let read = await localVault.login(record, signal)
  assert(read.password === source.password && read.totpSecret === source.totpSecret)
  entry = { ...source, password: '', totpSecret: '' }
  read = await localVault.login(record, signal)
  assert(read.password === '' && read.totpSecret === '')
  for (const changes of [{ recordId: 17 }, { email: 'other@example.test' }, { site: 'https://second.test' }]) {
    entry = { ...source, ...changes }
    await assert.rejects(localVault.login(record, signal), { code: 'local_changed' })
  }
  entry = { ...source, site: 'https://KEY.test:443' }
  assert.equal((await localVault.account()).site, entry.site)
  entry = undefined
  assert.equal(await localVault.account(), null)
  await assert.rejects(localVault.login(record, signal), { code: 'local_changed' })
})

test('absent local storage, malformed snapshots and read failures are distinguished without exposing input', async t => {
  const session = { get: async () => ({}) }
  replaceGlobal(t, 'chrome', { storage: { session } })
  assert.equal(await localVault.account(), null)
  for (const invalid of [null, {}, { ...source, recordId: 0 }, { ...source, password: undefined },
    { ...source, totpSecret: undefined }, { ...source, email: 'not an email' }, { ...source, site: 'http://public.test' }]) {
    session.get = async () => ({ [localKey]: invalid })
    await assert.rejects(localVault.account(), error => error instanceof VaultError && error.code === 'local_storage')
  }
  session.get = async () => { throw new Error('fixture-secret') }
  await assert.rejects(localVault.account(), error => error.code === 'local_storage' && !error.message.includes('fixture-secret'))
})

test('toolbar clicks can be consumed once, only by their own extension top-level accounts tab and before expiry', async () => {
  let now = 100, nextID = 20
  const tabs = { onRemoved: event(), create: async () => ({ id: ++nextID }), update: async () => {} }
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = { runtime, tabs, action: { onClicked: event() } }
  const source = await readFile(new URL('toolbar.js', assets), 'utf8')
  vm.runInNewContext(source, { chrome, Date: { now: () => now } })
  const take = async (tabId, changes = {}) => {
    let result
    const sender = { tab: { id: tabId }, id: runtime.id, frameId: 0, url: pickerURL, ...changes }
    await runtime.onMessage.emit({ type: 'take-toolbar-click' }, sender, value => { result = value })
    return result
  }
  assert.equal(await take(21), false)
  await chrome.action.onClicked.emit({ windowId: 4 })
  assert.equal(await take(21, { frameId: 1 }), undefined)
  assert.equal(await take(21, { url: 'https://example.test/' }), undefined)
  assert.equal(await take(21, { id: 'another-extension' }), undefined)
  assert.equal(await take(20), false)
  assert.equal(await take(21), true)
  assert.equal(await take(21), false)
  await chrome.action.onClicked.emit({ windowId: 4 })
  now += 31_000
  assert.equal(await take(22), false)
  await chrome.action.onClicked.emit({ windowId: 4 })
  await tabs.onRemoved.emit(23)
  assert.equal(await take(23), false)
})

test('extension messages cannot start a desktop login', async () => {
  const tabs = { onRemoved: event(), create: async () => assert.fail('unexpected login tab') }
  const runtime = { id: 'fixture', getURL: name => 'chrome-extension://fixture/' + name, onMessage: event() }
  const chrome = { runtime, tabs, action: { onClicked: event() } }
  vm.runInNewContext(await readFile(new URL('toolbar.js', assets), 'utf8'), { chrome })
  const sender = { id: runtime.id, frameId: 0, url: runtime.getURL('handoff.html'), tab: { id: 20, windowId: 4 } }
  const responses = await runtime.onMessage.emit({ type: 'keypouch-start-login', ticket: 'a'.repeat(32) }, sender,
    () => assert.fail('unexpected handoff'))
  assert.equal(responses.includes(true), false)
})

test('only the extension in a top-level login tab can schedule a bounded typing delay', async () => {
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = { runtime, tabs: { onRemoved: event() }, action: { onClicked: event() } }
  const scheduled = []
  const script = await readFile(new URL('toolbar.js', assets), 'utf8')
  vm.runInNewContext(script, { chrome, setTimeout: (callback, delay) => scheduled.push({ callback, delay }) })
  const message = { type: 'keypouch-login-delay', delay: 129 }
  const sender = { id: runtime.id, tab: { id: 3 }, frameId: 0, origin: 'https://auth.openai.com' }
  const responses = []
  for (const change of [{ id: 'another' }, { origin: 'https://example.test' }, { frameId: 1 }, { tab: undefined }]) {
    await runtime.onMessage.emit(message, { ...sender, ...change }, reply => responses.push(reply))
  }
  for (const delay of [undefined, '129', -1, 501, 0.5, Infinity]) {
    await runtime.onMessage.emit({ ...message, delay }, sender, reply => responses.push(reply))
  }
  assert.deepEqual(scheduled, [])
  assert.deepEqual(responses, [])
  const results = await runtime.onMessage.emit(message, sender, reply => responses.push(reply))
  assert(results.includes(true))
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].delay, 129)
  scheduled[0].callback()
  assert.deepEqual(responses, [true])
})

function uiElement() {
  return { children: [], events: {}, dataset: {}, hidden: true, value: '',
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = nodes },
    addEventListener(name, callback) { this.events[name] = callback },
  }
}

async function picker(t, options = {}) {
  const controls = new Map()
  const element = key => {
    if (!controls.has(key)) controls.set(key, uiElement())
    return controls.get(key)
  }
  const runtime = { id: 'fixture', onMessage: event(), getURL: name => 'chrome-extension://fixture/' + name,
    sendMessage: async () => { const clicked = state.clicked; state.clicked = false; return clicked },
  }
  const state = {
    entry: options.entry, clicked: options.clicked ?? false, keyReads: 0, storageReads: 0, permissionChecks: 0,
    targets: [], tabUpdates: [], injections: [], storageEvents: event(), runtime,
    targetURL: options.targetURL || 'https://chatgpt.com/', outcome: options.outcome || 'success',
  }
  replaceGlobal(t, 'chrome', {
    runtime,
    storage: { session: { get: async () => { state.storageReads++; return { [localKey]: state.entry } } }, onChanged: state.storageEvents },
    permissions: { contains: async () => { state.permissionChecks++; return false } },
    tabs: { getCurrent: async () => ({ id: 23, windowId: 2 }),
      get: async () => ({ id: 38, url: state.targetURL }),
      onRemoved: event(), onActivated: event(),
      create: async args => { state.targets.push(args); return { id: 38 } },
      update: async (...args) => state.tabUpdates.push(args),
    },
    scripting: { executeScript: async ({ args }) => {
      const [action] = args
      state.injections.push(action)
      if (!action.stage && !action.end && options.hold) await options.hold
      return [{ frameId: 0, documentId: 'fixture-document', result: action.end ? 'ended' : state.outcome }]
    } },
  })
  replaceGlobal(t, 'document', { getElementById: element, createElement: uiElement, addEventListener() {} })
  replaceGlobal(t, 'location', { hash: options.requestPage ? '#keypouch-login' : '' })
  replaceGlobal(t, 'window', { addEventListener() {} })
  replaceGlobal(t, 'navigator', { locks: { request: (_name, _options, task) => task({}) } })
  replaceGlobal(t, 'fetch', async url => {
    state.keyReads++
    return { ok: true, json: async () => url.endsWith('/local-login-attempt') ? { attempt: options.attempt } : { site: source.site } }
  })
  const accounts = await import(new URL('accounts.js?case=' + crypto.randomUUID(), assets))
  await nextTurn()
  return { state, element, accounts }
}

test('restoring or reloading the accounts page just shows local metadata. A toolbar click in its own tab starts exactly one login', async t => {
  const { state, element, accounts } = await picker(t, { entry: source })
  assert.equal(state.targets.length, 0)
  assert.equal(accounts.startRequestedLogin('b'.repeat(32), source), false)
  assert.equal(element('bound').hidden, false)
  assert.equal(element('web-session').hidden, true)
  const [accountRow] = element('bound-account').children
  const [button] = accountRow.children
  const [label] = button.children
  assert.equal(label.children[0].textContent, source.email)
  state.clicked = true
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 19 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.targets.length, 0)
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.targets.length, 1)
  assert.deepEqual(state.targets[0], { windowId: 2, url: 'https://chatgpt.com/', active: false })
  assert.equal(state.keyReads, 0)
  assert.equal(state.permissionChecks, 0)
  assert.equal(element('status').textContent, '已确认此实例登录的是所选 ChatGPT 账号。')
  assert.deepEqual(state.tabUpdates, [])
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.targets.length, 1)
})

test('a dedicated page consumes the requested account once and leaves the saved account alone', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, recordId: 178, email: 'requested@example.test', loginBinding: ticket + '.' + 'c'.repeat(43) }
  const { state, element, accounts } = await picker(t, { requestPage: true, entry: source, attempt: 'a'.repeat(32) })
  assert.equal(state.targets.length, 0)
  assert.equal(state.storageReads, 0)
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  assert.equal(state.targets.length, 0)
  assert.throws(() => accounts.startRequestedLogin('d'.repeat(32), entry), { code: 'login_request' })
  assert.equal(await accounts.startRequestedLogin(ticket, entry), true)
  assert.equal(state.targets.length, 1)
  assert.equal(element('login-email').textContent, entry.email)
  assert.equal(state.keyReads, 1)
  assert.equal(state.storageReads, 0)
  assert.equal(state.entry, source)
  await nextTurn()
  assert.equal(accounts.startRequestedLogin(ticket, entry), false)
  assert.equal(state.targets.length, 1)
})

test('an invalidated desktop request leaves the existing session alone', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, loginBinding: ticket + '.' + 'c'.repeat(43) }
  const { state, element, accounts } = await picker(t, { requestPage: true, entry: source })
  assert.equal(await accounts.startRequestedLogin(ticket, entry), false)
  assert.equal(state.targets.length, 0)
  assert.equal(state.keyReads, 1)
  assert.equal(state.storageReads, 0)
  assert.match(element('status').textContent, /无法确认本次 GPT 登录请求/)
})

test('a background login result leaves the current tab selected until the user opens ChatGPT', async t => {
  const { state, element } = await picker(t, { clicked: true, entry: source, outcome: 'mismatch' })
  assert.match(element('status').textContent, /邮箱与所选账号不同/)
  assert.deepEqual(state.tabUpdates, [])
  await element('show-gpt').events.click()
  assert.deepEqual(state.tabUpdates, [[38, { active: true }]])
})

test('the picker offers a same-tab retry without consuming the KeyPouch request twice', async t => {
  let now = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => { now += delay; return setImmediate(fn) })
  t.mock.method(globalThis, 'clearTimeout', clearImmediate)
  const ticket = 'b'.repeat(32)
  const entry = { ...source, loginBinding: ticket + '.' + 'c'.repeat(43) }
  const { state, element, accounts } = await picker(t, {
    requestPage: true, attempt: 'a'.repeat(32),
    targetURL: 'https://auth.openai.com/oauth/authorize', outcome: 'signInRedirect',
  })
  assert.equal(await accounts.startRequestedLogin(ticket, entry), true)
  for (let turn = 0; element('retry-redirect').hidden && turn < 50; turn++) await nextTurn()
  assert.equal(element('retry-redirect').hidden, false)
  assert.equal(element('show-gpt').hidden, false)
  assert.match(element('status').textContent, /登录跳转未完成/)
  assert.deepEqual(state.tabUpdates, [])
  state.targetURL = 'https://chatgpt.com/settings/account'
  state.outcome = 'success'
  element('retry-redirect').events.click()
  await nextTurn()
  assert.equal(element('retry-redirect').hidden, true)
  assert.equal(element('status').textContent, '已确认此实例登录的是所选 ChatGPT 账号。')
  assert.equal(state.targets.length, 1)
  assert.equal(state.keyReads, 1)
  assert.deepEqual(state.tabUpdates, [])
})

test('an unsynced toolbar action keeps the existing KeyPouch connection flow', async t => {
  const { state, element } = await picker(t, { clicked: true })
  assert.equal(state.targets.length, 0)
  assert.equal(state.keyReads, 1)
  assert.equal(state.permissionChecks, 1)
  assert.equal(element('grant').hidden, false)
})

test('refreshing or clearing this instance during an in-flight login stops the old attempt before the next submission', async t => {
  let resume
  const hold = new Promise(resolve => { resume = resolve })
  const { state, element } = await picker(t, { clicked: true, entry: source, hold })
  assert.equal(state.injections.length, 1)
  assert.equal(element('login-email').textContent, source.email)
  state.entry = { ...source, password: '', totpSecret: '' }
  await state.storageEvents.emit({ [localKey]: { oldValue: source, newValue: state.entry } }, 'session')
  resume()
  await nextTurn()
  assert(state.injections.every(action => !action.stage && !('value' in action)))
  assert.equal(element('status').textContent, '实例凭据已变更，请重新点击「登录 GPT」。')
  assert.equal(state.targets.length, 1)
  assert.equal(state.keyReads, 0)
})

test('a synchronized original can report a single outcome without exposing its password, seed or session', async t => {
  const { sendLoginResult } = await import('../../backend/internal/browser/builtinassets/keypouch-gpt/receipt.js')
  const token = 'a'.repeat(32)
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  replaceGlobal(t, 'chrome', { storage: { session: { get: async key => ({ [key]: entry }) } } })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    calls.push({ url, body: JSON.parse(request.body) })
    assert.equal(request.credentials, 'omit')
    assert.equal(request.redirect, 'error')
    return new Response(JSON.stringify(url.endsWith('/local-login-attempt') ? { attempt: token } : {}))
  })
  const signal = new AbortController().signal
  const record = await localVault.account()
  const credentials = await localVault.login(record, signal)
  assert.equal(credentials.attempt, token)
  assert.equal(await sendLoginResult(record.site, token, record.email, undefined, signal), undefined)
  assert.equal(await sendLoginResult(record.site, token, record.email, 'success', signal), true)
  assert.deepEqual(calls, [
    { url: source.site + '/api/gpt-plugin/local-login-attempt', body: { binding: entry.loginBinding } },
    { url: source.site + '/api/gpt-plugin/login-result', body: { attempt: token, email: source.email, result: 'success' } },
  ])
})
