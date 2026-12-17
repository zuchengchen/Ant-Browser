import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import vm from 'node:vm'
import { desktopGPTLogin, localKey, localVault, validateLocalRecord } from '../../backend/internal/browser/builtinassets/keypouch-gpt/local.js'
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

test('the picker shows the packaged plugin version', async () => {
  const html = await readFile(new URL('accounts.html', assets), 'utf8')
  const js = await readFile(new URL('accounts.js', assets), 'utf8')
  const css = await readFile(new URL('accounts.css', assets), 'utf8')
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
  assert.equal(manifest.version, '1.4.45')
  assert.equal(manifest.background.service_worker, 'toolbar-v1-4-45.js')
  assert.match(html, /id="version"/)
  assert.match(js, /getManifest\?\.\(\)\?\.version/)
  assert.match(css, /#version/)
})
const source = { recordId: 16, site: 'https://key.test', email: 'first@example.test', password: ' fixture ', totpSecret: 'test-only-value' }
const pickerURL = 'chrome-extension://fixture/accounts.html'
const passwordURL = 'https://auth.openai.com/log-in/password'
const helpURL = 'https://help.openai.com/en/collections/3742473-chatgpt'
const helpTab = { id: 42, windowId: 2, active: true, incognito: false, url: helpURL, status: 'complete' }
const record = { id: source.recordId, site: source.site, email: source.email }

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

async function loadToolbar(t, chrome) {
  chrome.storage ??= { onChanged: event() }
  replaceGlobal(t, 'chrome', chrome)
  await import(new URL('toolbar.js?case=' + crypto.randomUUID(), assets))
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

test('a bound password-page login retrieves only the selected password without an attempt or TOTP', async t => {
  let entry = { recordId: source.recordId, email: source.email, site: source.site, password: source.password,
    get totpSecret() { assert.fail('unexpected TOTP access') }, get loginBinding() { assert.fail('unexpected login receipt') } }
  replaceGlobal(t, 'chrome', { storage: { session: { get: async () => ({ [localKey]: entry }) } } })
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'))
  assert.deepEqual(await localVault.passwordRecord(), record)
  const signal = new AbortController().signal
  assert.deepEqual(await localVault.passwordLogin(record, signal), { email: source.email, password: source.password })
  entry.recordId++
  await assert.rejects(localVault.passwordLogin(record, signal), { code: 'local_changed' })
  entry = { ...source, password: '' }
  assert.equal(await localVault.passwordRecord(), null)
  await assert.rejects(localVault.passwordLogin(record, signal), { code: 'local_changed' })
})

test('toolbar clicks can be consumed once, only by their own extension top-level accounts tab and before expiry', async t => {
  let now = 100, nextID = 20
  const tabs = { onRemoved: event(), create: async () => ({ id: ++nextID }), update: async () => {} }
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = { runtime, tabs, action: { onClicked: event() } }
  t.mock.method(Date, 'now', () => now)
  await loadToolbar(t, chrome)
  const take = async (tabId, changes = {}) => {
    let result
    const sender = { tab: { id: tabId, windowId: 4 }, id: runtime.id, frameId: 0, url: pickerURL, ...changes }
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

test('extension messages cannot start a desktop login', async t => {
  const tabs = { onRemoved: event(), create: async () => assert.fail('unexpected login tab') }
  const runtime = { id: 'fixture', getURL: name => 'chrome-extension://fixture/' + name, onMessage: event() }
  const chrome = { runtime, tabs, action: { onClicked: event() } }
  await loadToolbar(t, chrome)
  const sender = { id: runtime.id, frameId: 0, url: runtime.getURL('handoff.html'), tab: { id: 20, windowId: 4 } }
  const responses = await runtime.onMessage.emit({ type: 'keypouch-start-login', ticket: 'a'.repeat(32) }, sender,
    () => assert.fail('unexpected handoff'))
  assert.equal(responses.includes(true), false)
})

test('the toolbar distinguishes the selected Help Center tab, ordinary login and a rebind request', async t => {
  let pickerID = 50
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = {
    runtime, action: { onClicked: event() },
    tabs: { onRemoved: event(), create: async () => ({ id: ++pickerID }), update: async () => {} },
  }
  await loadToolbar(t, chrome)
  const take = async () => {
    let reply
    const sender = { id: runtime.id, frameId: 0, url: pickerURL, tab: { id: pickerID, windowId: 2 } }
    await runtime.onMessage.emit({ type: 'take-toolbar-click' }, sender, value => { reply = value })
    return reply
  }
  const click = changes => chrome.action.onClicked.emit({ ...helpTab, ...changes })
  for (const changes of [
    { pendingUrl: 'https://example.test/' }, { url: 'about:blank', pendingUrl: helpURL },
    { incognito: true }, { active: false }, { id: undefined },
  ]) await click(changes)
  assert.equal(pickerID, 50)
  await click()
  assert.deepEqual(await take(), { helpPage: { tabId: helpTab.id, windowId: 2 } })
  assert.equal(await take(), false)
  await click({ url: 'https://help.openai.com.example.test/en/collections/3742473-chatgpt' })
  assert.equal(await take(), true)
  const sender = { id: runtime.id, frameId: 0, tab: { id: 38, windowId: 2 }, origin: 'https://chatgpt.com' }
  const message = { type: 'chatgpt-rebind-login' }
  await runtime.onMessage.emit(message, { ...sender, origin: 'https://help.openai.com' }, () => assert.fail('unexpected rebind'))
  assert.equal(pickerID, 52)
  let started
  await runtime.onMessage.emit(message, sender, reply => { started = reply })
  await nextTurn()
  assert.equal(started, true)
  assert.deepEqual(await take(), { rebind: true })
})

test('a genuine password-page toolbar click is tied to its tab, window, main document and unchanged local record', async t => {
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const clicked = { id: 38, windowId: 2, active: true, incognito: false, url: passwordURL + '?private=fixture' }
  let current = clicked, address = clicked.url, frameId = 0, subframe = false, pickerID = 50
  const chrome = {
    runtime, action: { onClicked: event() },
    storage: { session: { get: async () => ({ [localKey]: source }) }, onChanged: event() },
    tabs: { onRemoved: event(), create: async () => ({ id: ++pickerID }), get: async () => current, update: async () => {} },
    scripting: { executeScript: async options => {
      assert.deepEqual(options.target, { tabId: clicked.id, frameIds: [0] })
      assert.equal(options.world, 'ISOLATED')
      const window = {}
      window.top = subframe ? {} : window
      const check = vm.runInNewContext('(' + options.func.toString() + ')', { window, URL, location: new URL(address) })
      return [{ frameId, documentId: 'selected-document', result: check(...options.args) }]
    } },
  }
  await loadToolbar(t, chrome)
  const take = async (overrides = {}) => {
    let reply
    const sender = { id: runtime.id, frameId: 0, url: pickerURL, tab: { id: pickerID, windowId: clicked.windowId, incognito: false }, ...overrides }
    await runtime.onMessage.emit({ type: 'take-toolbar-click' }, sender, value => { reply = value })
    return reply
  }
  const click = (changes = {}) => chrome.action.onClicked.emit({ ...clicked, ...changes })
  await click()
  assert.equal(await take({ id: 'another-extension' }), undefined)
  const expected = { tabId: clicked.id, windowId: clicked.windowId }
  assert.deepEqual(await take(), { passwordPage: { ...expected, documentId: 'selected-document', record } })
  assert.equal(await take(), false)

  await click()
  await chrome.storage.onChanged.emit({ [localKey]: {} }, 'session')
  assert.deepEqual(await take(), { passwordPage: expected })
  await click()
  assert.equal(await take({ tab: { id: pickerID, windowId: 9 } }), false)
  for (const setup of [
    () => { current = { ...clicked, windowId: 8 } },
    () => { address = 'https://example.test/log-in/password' },
    () => { address = 'https://name@auth.openai.com/log-in/password' },
    () => { address = 'https://auth.openai.com/consent' },
    () => { subframe = true },
    () => { frameId = 2 },
  ]) {
    current = clicked; address = clicked.url; subframe = false; frameId = 0
    setup()
    await click()
    assert.deepEqual(await take(), { passwordPage: expected })
  }
  await click({ pendingUrl: passwordURL + '?changing' })
  assert.deepEqual(await take(), { passwordPage: expected })
  await click({ incognito: true })
  assert.deepEqual(await take(), { passwordPage: expected })
  await click({ url: 'https://auth.openai.com.example.test/log-in/password' })
  assert.equal(await take(), true)
})

test('only the extension in a top-level login tab can schedule a bounded typing delay', async t => {
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = { runtime, tabs: { onRemoved: event() }, action: { onClicked: event() } }
  const scheduled = []
  await loadToolbar(t, chrome)
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => scheduled.push({ callback, delay }))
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
    targets: [], tabUpdates: [], removedTabs: [], injections: [], storageEvents: event(), runtime,
    queries: [], helpTab: options.helpTab, helpChecks: [], helpActions: [],
    targetURL: options.targetURL || 'https://chatgpt.com/', targetWindowId: options.targetWindowId ?? 2,
    pickerActive: options.pickerActive ?? true, outcome: options.outcome || 'success',
  }
  replaceGlobal(t, 'chrome', {
    runtime,
    storage: { session: { get: async keys => {
      const names = Array.isArray(keys) ? keys : [keys]
      if (names.length === 1 && names[0] === 'antRebindLoginEmail') return { antRebindLoginEmail: options.rebindEmail }
      state.storageReads++
      return { [localKey]: state.entry }
    } }, onChanged: state.storageEvents },
    permissions: { contains: async () => { state.permissionChecks++; return false } },
    tabs: { getCurrent: async () => state.missingCurrentTab ? undefined : ({ id: 23, windowId: 2, incognito: false, active: state.pickerActive }),
      get: async id => id === state.helpTab?.id ? state.helpTab : ({ id, windowId: state.targetWindowId, incognito: false, url: state.targetURL }),
      query: async query => {
        state.queries.push(query)
        return state.helpTab && state.helpTab.windowId === query.windowId ? [state.helpTab] : []
      },
      onRemoved: event(), onActivated: event(), onDetached: event(),
      create: async args => {
        state.targets.push(args)
        if (args.url === helpURL) {
          state.helpTab = { ...helpTab, ...args }
          return state.helpTab
        }
        return { id: 38 }
      },
      update: async (...args) => state.tabUpdates.push(args),
      remove: async tabId => state.removedTabs.push(tabId),
    },
    scripting: { executeScript: async ({ target, args }) => {
      if (target.tabId === state.helpTab?.id) {
        if (args[0].stage) state.helpActions.push(args[0].stage)
        const result = options.helpResults?.[state.helpChecks.length] ?? 'helpSignedIn'
        state.helpChecks.push(target.tabId)
        return [{ frameId: 0, documentId: 'help-document', result }]
      }
      const [action] = args
      state.injections.push(action)
      if (action.stage === 'password' && options.afterPassword) {
        state.outcome = options.afterPassword
        return [{ frameId: 0, documentId: 'fixture-document', result: 'submitted' }]
      }
      if (!action.stage && !action.end && options.hold) await options.hold
      return [{ frameId: 0, documentId: 'fixture-document', result: action.end ? 'ended' : state.outcome }]
    } },
  })
  replaceGlobal(t, 'document', { getElementById: element, createElement: uiElement, addEventListener() {} })
  replaceGlobal(t, 'location', options.requestPageSearch
    ? { hash: '', search: options.requestPageSearch, href: 'chrome-extension://fixture/accounts.html' + options.requestPageSearch }
    : { hash: options.requestPage ? '#keypouch-login' : '', search: '', href: options.requestPage ? 'chrome-extension://fixture/accounts.html#keypouch-login' : 'chrome-extension://fixture/accounts.html' })
  replaceGlobal(t, 'window', { addEventListener() {} })
  replaceGlobal(t, 'navigator', { locks: { request: (_name, _options, task) => task(options.busy ? null : {}) } })
  replaceGlobal(t, 'fetch', async (url, init) => {
    state.keyReads++
    if (options.onFetch) return options.onFetch(url, init)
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
  assert.equal(accounts.startDesktopLogin(source), false)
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
  assert.deepEqual(state.targets, [
    { windowId: 2, url: 'https://chatgpt.com/', active: false },
    { windowId: 2, url: helpURL, active: false },
  ])
  assert.deepEqual(state.queries.map(query => query.windowId), [2])
  assert.deepEqual(state.helpChecks, [helpTab.id])
  assert.equal(state.keyReads, 0)
  assert.equal(state.permissionChecks, 0)
  assert(state.injections.every(action => !action.reauthenticateSameAccount))
  assert(!state.injections.some(action => action.desktopRefund))
  assert.match(element('status').textContent, /帮助/)
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [23])
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.targets.length, 2)
  assert.deepEqual(state.helpChecks, [helpTab.id])
})

test('a successful toolbar login reuses the collection in the same window', async t => {
  const existing = { ...helpTab, id: 71, url: helpURL + '?source=bookmark#topics' }
  const { state } = await picker(t, { entry: source, clicked: true, helpTab: existing })
  assert.deepEqual(state.queries.map(query => query.windowId), [2])
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.helpChecks, [71])
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [23])
})

test('a different Help Center collection is left alone', async t => {
  const existing = { ...helpTab, id: 71, url: 'https://help.openai.com/en/collections/123-other' }
  const { state } = await picker(t, { entry: source, clicked: true, helpTab: existing })
  assert.deepEqual(state.targets[1], { windowId: 2, url: helpURL, active: false })
  assert.deepEqual(state.helpChecks, [helpTab.id])
  assert.deepEqual(state.tabUpdates, [])
})

test('a Help Center challenge keeps the assistant open with a link to the Help Center tab', async t => {
  const { state, element } = await picker(t, { entry: source, clicked: true, helpResults: ['challenge'] })
  assert.deepEqual(state.helpChecks, [helpTab.id])
  assert.deepEqual(state.removedTabs, [])
  assert.match(element('status').textContent, /人机验证/)
  assert.equal(element('show-gpt').hidden, false)
  await element('show-gpt').events.click()
  assert.deepEqual(state.tabUpdates, [[helpTab.id, { active: true }]])
})

test('a toolbar click on an authenticated collection only checks that tab without a KeyPouch attempt', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  const { state } = await picker(t, { entry, clicked, helpTab })
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.injections, [])
  assert.deepEqual(state.helpChecks, [helpTab.id])
  assert.deepEqual(state.helpActions, [])
  assert.equal(state.storageReads, 0)
  assert.equal(state.keyReads, 0)
  assert.deepEqual(state.removedTabs, [23])
})

test('a signed-out collection requests the instance account for that tab without a ChatGPT receipt', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  // The initial check and the recheck with the selected account both see Login.
  const { state, element } = await picker(t, { entry, clicked, helpTab, helpResults: ['helpLogin', 'helpLogin', 'helpSignedIn'] })
  assert.equal(element('login-email').textContent, source.email)
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.helpActions, ['helpLogin'])
  assert.deepEqual(state.injections, [])
  assert.equal(state.keyReads, 0)
  assert.deepEqual(state.removedTabs, [23])
})

test('a Help Center tab that moved or navigated before the click was consumed cannot start a replacement login', async t => {
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  for (const [name, changes] of [['other window', { windowId: 3 }], ['other website', { url: 'https://example.test/' }]]) {
    await t.test(name, async t => {
      const { state } = await picker(t, { entry: source, clicked, helpTab: { ...helpTab, ...changes } })
      assert.deepEqual(state.targets, [])
      assert.deepEqual(state.helpChecks, [])
      assert.deepEqual(state.injections, [])
      assert.equal(state.keyReads, 0)
    })
  }
})

test('a rebind click applies its new address to ChatGPT only', async t => {
  const rebindEmail = { email: 'updated@example.test', at: Date.now() }
  const { state, element } = await picker(t, { entry: source, clicked: { rebind: true }, rebindEmail })
  assert.equal(element('login-email').textContent, rebindEmail.email)
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.removedTabs, [23])
})

test('only an explicit trusted click on the locally bound account opens a fresh official website login', async t => {
  const { state, element } = await picker(t, { entry: source })
  const [row] = element('bound-account').children
  const reauthenticate = row.children.find(button => button.textContent === '在 ChatGPT 官网重新登录')
  assert.ok(reauthenticate)
  reauthenticate.events.click({ isTrusted: false })
  await nextTurn()
  assert.deepEqual(state.targets, [])
  reauthenticate.events.click({ isTrusted: true })
  await nextTurn()
  assert.equal(state.targets.length, 1)
  assert.equal(state.targets[0].windowId, 2)
  assert.equal(state.targets[0].url, 'https://chatgpt.com/')
  assert(state.injections.some(action => action.reauthenticateSameAccount === true))
  assert(!state.injections.some(action => action.desktopRefund))
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.tabUpdates, [])
})

test('a desktop request still starts when the request marker is a query string or appears after the picker module loads', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, loginBinding: ticket + '.' + 'c'.repeat(43), loginAttempt: 'a'.repeat(32) }
  const late = await picker(t, { entry: source })
  assert.equal(late.accounts.startRequestedLogin(ticket, entry), false)
  globalThis.location.hash = '#keypouch-login'
  assert.equal(await late.accounts.startRequestedLogin(ticket, entry), true)
  const queried = await picker(t, { entry: source, requestPageSearch: '?keypouch-login=1' })
  assert.equal(await queried.accounts.startRequestedLogin(ticket, entry), true)
  assert.equal(queried.state.targets.length, 1)
})

test('a dedicated page consumes the requested account once and leaves the saved account alone', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, recordId: 178, email: 'requested@example.test', loginBinding: ticket + '.' + 'c'.repeat(43) }
  const { state, element, accounts } = await picker(t, {
    requestPage: true, entry: source, attempt: 'a'.repeat(32),
    rebindEmail: { email: 'rebind@example.test', at: Date.now() },
  })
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
  assert(state.injections.some(action => action.useAccountSwitcher))
  assert(!state.injections.some(action => action.desktopRefund))
  assert.deepEqual(state.removedTabs, [23])
  assert.deepEqual(state.queries, [])
  assert.equal(accounts.startRequestedLogin(ticket, entry), false)
  assert.equal(state.targets.length, 1)
})

test('the local refund account can be read once and carries no remote login receipt', async () => {
  const { record, vault } = desktopGPTLogin(source)
  const signal = new AbortController().signal
  assert.deepEqual(await vault.login(record, signal), {
    email: source.email, password: source.password, totpSecret: source.totpSecret,
  })
  await assert.rejects(vault.login(record, signal), { code: 'login_request' })
})

test('a refund uses the selected desktop account without pairing, receipts or changing the instance account', async t => {
  const entry = { ...source, recordId: 178, email: 'requested@example.test' }
  const { state, element, accounts } = await picker(t, {
    requestPageSearch: '?keypouch-login=1', entry: source,
    rebindEmail: { email: 'rebind@example.test', at: Date.now() },
  })
  const ticket = 'b'.repeat(32)
  const signed = { ...entry, loginBinding: ticket + '.' + 'c'.repeat(43) }
  assert.throws(() => accounts.startRequestedLogin(ticket, entry), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin(signed), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin({ ...entry, desktopLogin: { port: 1234, grant: 'c'.repeat(64) } }), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin({ ...entry, loginAttempt: 'a'.repeat(32) }), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin({ ...entry, email: '' }), { code: 'local_storage' })
  assert.equal(await accounts.startDesktopLogin(entry), true)
  await nextTurn()
  assert.equal(element('login-email').textContent, entry.email)
  assert(state.injections.some(action => action.useAccountSwitcher && action.desktopRefund))
  assert.deepEqual(state.removedTabs, [23])
  assert.equal(accounts.startDesktopLogin(source), false)
  assert.equal(accounts.startRequestedLogin(ticket, signed), false)
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.equal(state.keyReads, 0)
  assert.equal(state.permissionChecks, 0)
  assert.equal(state.storageReads, 0)
  assert.equal(state.entry, source)
})

test('a local refund leaves the running login in control of the instance', async t => {
  const { state, element, accounts } = await picker(t, { requestPage: true, busy: true })
  assert.equal(await accounts.startDesktopLogin(source), 'busy')
  assert.match(element('status').textContent, /另一个窗口正在登录 GPT/)
  assert.deepEqual(state.targets, [])
  assert.equal(state.keyReads, 0)
  assert.equal(state.storageReads, 0)
})

test('a desktop handoff reports a busy instance and shows why no login tab was opened', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, loginBinding: ticket + '.' + 'c'.repeat(43) }
  const { state, element, accounts } = await picker(t, { requestPage: true, busy: true })
  assert.equal(await accounts.startRequestedLogin(ticket, entry), 'busy')
  assert.match(element('status').textContent, /另一个窗口正在登录 GPT/)
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.removedTabs, [])
  assert.equal(state.keyReads, 0)
})

test('a password-page click uses the existing OpenAI tab and makes no KeyPouch receipt or network request', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const clicked = { passwordPage: { tabId: 38, windowId: 2, documentId: 'fixture-document', record } }
  const { state, element } = await picker(t, { entry, clicked, targetURL: passwordURL, outcome: 'mismatch' })
  assert.equal(element('login-email').textContent, source.email)
  assert.match(element('status').textContent, /邮箱与所选账号不同/)
  assert.equal(state.storageReads, 1)
  assert.equal(state.keyReads, 0)
  assert.equal(state.permissionChecks, 0)
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.tabUpdates, [[38, { active: true }]])
  assert.ok(state.injections.every(action => !action.value))
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.storageReads, 1)
})

test('an unavailable password record or moved source window hands control back without a replacement login', async t => {
  const target = { tabId: 38, windowId: 2, documentId: 'fixture-document', record }
  for (const [options, refocused] of [
    [{ entry: source, clicked: { passwordPage: { ...target, record: null } } }, true],
    [{ entry: { ...source, recordId: source.recordId + 1 }, clicked: { passwordPage: target } }, true],
    [{ entry: source, targetWindowId: 6, clicked: { passwordPage: target } }, false],
    [{ entry: source, targetURL: 'https://example.test/log-in/password', clicked: { passwordPage: target } }, false],
    [{ entry: source, pickerActive: false, clicked: { passwordPage: { tabId: 38, windowId: 2 } } }, false],
  ]) {
    await t.test(async t => {
      const { state, element } = await picker(t, { targetURL: passwordURL, ...options })
      assert.match(element('status').textContent, /OpenAI|原页/)
      assert.deepEqual(state.tabUpdates, refocused ? [[38, { active: true }]] : [])
      assert.deepEqual(state.targets, [])
      assert.deepEqual(state.injections, [])
      assert.equal(state.keyReads, 0)
      assert.equal(state.permissionChecks, 0)
    })
  }
})

test('a valid desktop request still starts when KeyPouch does not issue a receipt', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, loginBinding: ticket + '.' + 'c'.repeat(43) }
  const { state, element, accounts } = await picker(t, { requestPage: true, entry: source })
  assert.equal(await accounts.startRequestedLogin(ticket, entry), true)
  assert.equal(state.targets.length, 1)
  assert.equal(state.keyReads, 1)
  assert.equal(state.storageReads, 0)
  assert.equal(element('login-email').textContent, entry.email)
})

test('a desktop-provided login attempt starts without calling KeyPouch from the instance', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, recordId: 178, email: 'requested@example.test', loginBinding: ticket + '.' + 'c'.repeat(43), loginAttempt: 'a'.repeat(32) }
  const { state, element, accounts } = await picker(t, { requestPage: true, entry: source, attempt: 'z'.repeat(32) })
  assert.equal(await accounts.startRequestedLogin(ticket, entry), true)
  assert.equal(state.targets.length, 1)
  assert.equal(element('login-email').textContent, entry.email)
  assert.equal(state.keyReads, 0)
})

test('a requested login still opens ChatGPT when the request tab has no window id', async t => {
  const ticket = 'b'.repeat(32)
  const entry = { ...source, loginBinding: ticket + '.' + 'c'.repeat(43), loginAttempt: 'a'.repeat(32) }
  const { state, accounts } = await picker(t, { requestPage: true, entry: source })
  state.missingCurrentTab = true
  assert.equal(await accounts.startRequestedLogin(ticket, entry), true)
  assert.deepEqual(state.targets, [{ url: 'https://chatgpt.com/', active: false }])
})

test('a background login result leaves the current tab selected until the user opens ChatGPT', async t => {
  const { state, element } = await picker(t, { clicked: true, entry: source, outcome: 'mismatch' })
  assert.match(element('status').textContent, /邮箱与所选账号不同/)
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [])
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

async function waitForReceiptNotice(element) {
  for (let i = 0; i < 100; i++) {
    if (/回填|保存登录结果/.test(element('status').textContent)) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.fail('missing terminal receipt message')
}

test('a login under the new email never uses the old email to claim or submit a result', async t => {
  const rebindEmail = { email: 'updated@example.test', at: Date.now() }
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const { state, element } = await picker(t, { entry, clicked: { rebind: true }, rebindEmail,
    outcome: 'password', afterPassword: 'success', attempt: 'a'.repeat(32) })
  await waitForReceiptNotice(element)
  assert(state.injections.some(action => action.email === rebindEmail.email))
  assert(state.injections.some(action => action.stage === 'password'))
  assert.equal(state.keyReads, 0)
  assert.match(element('status').textContent, /未回填到原记录/)
})

test('a current desktop login saves the verified address to the local queue via only its scoped grant', async t => {
  const binding = { port: 22222, grant: 'c'.repeat(64) }
  const attempt = 'a'.repeat(32)
  const entry = { ...source, email: 'updated@example.test', desktopLogin: binding, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  for (const [label, outcome, expected, reply, message] of [
    ['accepted', 'success', 'success', { localSaved: true, supported: true }, /等待 KeyPouch 同步/],
    ['rejected', 'credentialRejected', 'rejected', { localSaved: true, supported: true }, /等待 KeyPouch 同步/],
    ['old server', 'success', 'success', { localSaved: true }, /尚未确认支持安全回填/],
    ['conflict', 'success', 'success', null, /本机未确认保存登录结果/],
  ]) {
    await t.test(label, async t => {
      const calls = []
      const onFetch = async (url, init) => {
        calls.push({ url, credentials: init.credentials, redirect: init.redirect, body: JSON.parse(init.body) })
        if (calls.length === 1) return new Response(JSON.stringify({ attempt }))
        return reply ? new Response(JSON.stringify(reply)) : new Response('', { status: 409 })
      }
      const { state, element } = await picker(t, { entry, clicked: { rebind: true },
        rebindEmail: { email: entry.email, at: Date.now() }, outcome: 'password', afterPassword: outcome, onFetch })
      await waitForReceiptNotice(element)
      const base = { url: 'http://127.0.0.1:22222/gpt-login/receipt', credentials: 'omit', redirect: 'error' }
      const identify = { grant: binding.grant, email: entry.email }
      assert.deepEqual(calls, [{ ...base, body: identify }, { ...base, body: { ...identify, attempt, result: expected } }])
      assert.match(element('status').textContent, message)
      if (!reply?.supported) assert.deepEqual(state.removedTabs, [])
      assert(!JSON.stringify(state.injections).includes(binding.grant))
      assert(!JSON.stringify(state.injections).includes(attempt))
    })
  }
})

test('an existing desktop session or mismatched login never submits a verdict', async t => {
  for (const outcome of ['success', 'mismatch']) {
    await t.test(outcome, async t => {
      const entry = { ...source, desktopLogin: { port: 22222, grant: 'c'.repeat(64) } }
      const calls = []
      const onFetch = async (url, init) => {
        calls.push(JSON.parse(init.body))
        return new Response(JSON.stringify({ attempt: 'a'.repeat(32) }))
      }
      const { state } = await picker(t, { entry, clicked: true, outcome, onFetch })
      await nextTurn()
      assert(state.injections.some(action => action.email === source.email))
      assert.deepEqual(calls, [{ grant: entry.desktopLogin.grant, email: source.email }])
    })
  }
})

test('missing desktop confirmation never falls back to a stale paired login or hides the warning', async t => {
  for (const unavailable of [true, false]) {
    await t.test(unavailable ? 'vault unavailable' : 'desktop request denied', async t => {
      const desktopLogin = unavailable ? { unavailable: true } : { port: 22222, grant: 'c'.repeat(64) }
      const entry = { ...source, desktopLogin, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
      const calls = []
      const onFetch = async url => {
        calls.push(url)
        return new Response('', { status: 403 })
      }
      const { state, element } = await picker(t, { entry, clicked: true, outcome: 'password', afterPassword: 'success', onFetch })
      await waitForReceiptNotice(element)
      assert.deepEqual(calls, unavailable ? [] : ['http://127.0.0.1:22222/gpt-login/receipt'])
      assert.match(element('status').textContent, /本机未确认保存登录结果/)
      assert.equal(state.removedTabs.length, 0)
    })
  }
})
