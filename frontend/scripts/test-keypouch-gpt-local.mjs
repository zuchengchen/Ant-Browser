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

test('the picker shows the packaged plugin version without website pairing controls', async () => {
  const html = await readFile(new URL('accounts.html', assets), 'utf8')
  const js = await readFile(new URL('accounts.js', assets), 'utf8')
  const css = await readFile(new URL('accounts.css', assets), 'utf8')
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
  assert.equal(manifest.version, '1.4.56')
  assert.equal(manifest.background.service_worker, 'toolbar-v1-4-56.js')
  assert.deepEqual(manifest.optional_host_permissions ?? [], [])
  assert.doesNotMatch(html, /id="(?:web-session|grant)"/)
  assert.match(html, /id="version"/)
  assert.match(js, /getManifest\?\.\(\)\?\.version/)
  assert.match(css, /#version/)
})
const source = { recordId: 16, site: 'https://key.test', email: 'first@example.test', password: ' fixture ', totpSecret: 'test-only-value' }
const pickerURL = 'chrome-extension://fixture/accounts.html'
const passwordURL = 'https://auth.openai.com/log-in/password'
const helpURL = 'https://help.openai.com/en/collections/3742473-chatgpt'
const helpTab = { id: 42, windowId: 2, active: true, incognito: false, url: helpURL, status: 'complete' }
const helpMenu = 'keypouch-gpt-login-help'
const progressMenu = 'keypouch-gpt-view-progress'
const record = { id: source.recordId, site: source.site, email: source.email }
const receiptURL = 'http://127.0.0.1:22222/gpt-login/receipt'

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

function guardRequests(t, onFetch) {
  let unexpected = 0
  replaceGlobal(t, 'fetch', async (url, init) => {
    if (url === receiptURL && onFetch) return onFetch(url, init)
    unexpected++
    throw new Error('unexpected request outside the mocked desktop receipt')
  })
  // An error may be caught by the UI, so check attempted requests independently.
  t.after(() => assert.equal(unexpected, 0, 'unexpected network request'))
}

async function loadToolbar(t, chrome) {
  guardRequests(t)
  chrome.storage ??= { onChanged: event() }
  chrome.runtime.onInstalled ??= event()
  chrome.contextMenus ??= { create() {}, onClicked: event() }
  replaceGlobal(t, 'chrome', chrome)
  await import(new URL('toolbar.js?case=' + crypto.randomUUID(), assets))
}

test('local metadata hides secrets, and each login reads a complete fresh snapshot of the same site and record', async t => {
  guardRequests(t)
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
  guardRequests(t)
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
  guardRequests(t)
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
  await chrome.action.onClicked.emit({ windowId: 4, incognito: false })
  assert.equal(await take(21, { frameId: 1 }), undefined)
  assert.equal(await take(21, { url: 'https://example.test/' }), undefined)
  assert.equal(await take(21, { id: 'another-extension' }), undefined)
  assert.equal(await take(20), false)
  assert.equal(await take(21), true)
  assert.equal(await take(21), false)
  await chrome.action.onClicked.emit({ windowId: 4, incognito: false })
  now += 31_000
  assert.equal(await take(22), false)
  await chrome.action.onClicked.emit({ windowId: 4, incognito: false })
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

test('a failed notification to the existing picker only opens a replacement for an unused click', async t => {
  for (const claimed of [false, true]) {
    await t.test(claimed ? 'picker already claimed the click' : 'picker closed before delivery', async t => {
      const created = [], updated = []
      const existingID = 22, replacementID = 23
      const take = async id => {
        let permit
        const sender = { id: runtime.id, frameId: 0, url: pickerURL, tab: { id, windowId: 2 } }
        await runtime.onMessage.emit({ type: 'take-toolbar-click' }, sender, value => { permit = value })
        return permit
      }
      const runtime = {
        id: 'fixture', getURL: () => pickerURL, onMessage: event(),
        getContexts: async () => [{ tabId: existingID }],
        sendMessage: async message => {
          assert.deepEqual(message, { type: 'toolbar-click', tabId: existingID })
          if (claimed) assert.equal(await take(existingID), true)
          throw new Error('receiver closed')
        },
      }
      const tabs = {
        onRemoved: event(),
        create: async options => { created.push(options); return { id: replacementID } },
        update: async (id, options) => updated.push({ id, ...options }),
      }
      const chrome = { runtime, tabs, action: { onClicked: event() } }
      await loadToolbar(t, chrome)
      await chrome.action.onClicked.emit({ windowId: 2, url: 'about:blank', incognito: false })
      assert.deepEqual(created, claimed ? [] : [{ windowId: 2, url: 'about:blank', active: false }])
      assert.deepEqual(updated, claimed ? [] : [{ id: replacementID, url: pickerURL }])
      assert.equal(await take(existingID), false)
      assert.equal(await take(replacementID), !claimed)
      assert.equal(await take(replacementID), false)
    })
  }
})

test('the toolbar starts ChatGPT login on a Help Center tab and uses a separate Help menu', async t => {
  let pickerID = 50
  const opens = []
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = {
    runtime, action: { onClicked: event() },
    tabs: { onRemoved: event(), create: async options => { opens.push(options); return { id: ++pickerID } }, update: async () => {} },
  }
  await loadToolbar(t, chrome)
  const take = async (url = pickerURL) => {
    let reply
    const sender = { id: runtime.id, frameId: 0, url, tab: { id: pickerID, windowId: 2 } }
    await runtime.onMessage.emit({ type: 'take-toolbar-click' }, sender, value => { reply = value })
    return reply
  }
  const click = changes => chrome.action.onClicked.emit({ ...helpTab, ...changes })
  const clickHelp = changes => chrome.contextMenus.onClicked.emit({ menuItemId: helpMenu }, { ...helpTab, ...changes })
  for (const changes of [
    { pendingUrl: 'https://example.test/' }, { url: 'about:blank', pendingUrl: helpURL },
    { incognito: true }, { active: false }, { id: undefined },
    { url: 'https://help.openai.com/en/collections/123-other' },
    { url: 'https://help.openai.com.example.test/en/collections/3742473-chatgpt' },
  ]) await clickHelp(changes)
  assert.equal(pickerID, 50)
  await click()
  assert.equal(await take(), true)
  assert.equal(await take(), false)
  await clickHelp({ url: helpURL + '/?source=bookmark#topics' })
  assert.deepEqual(await take(), { helpPage: { tabId: helpTab.id, windowId: helpTab.windowId } })
  assert.equal(await take(), false)
  const sender = { id: runtime.id, frameId: 0, tab: { id: 38, windowId: 2, incognito: false }, origin: 'https://chatgpt.com' }
  const message = { type: 'chatgpt-rebind-login', email: 'new@example.test' }
  await runtime.onMessage.emit(message, { ...sender, origin: 'https://help.openai.com' }, () => assert.fail('unexpected rebind'))
  assert.equal(pickerID, 52)
  let started
  await runtime.onMessage.emit(message, sender, reply => { started = reply })
  await nextTurn()
  assert.equal(started, true)
  assert.deepEqual(await take(pickerURL + '#rebind'), { rebind: true, email: message.email })
  assert.deepEqual(opens.at(-1), { windowId: 2, url: 'about:blank', active: false, openerTabId: 38 })
  assert.equal(await take(pickerURL + '#rebind'), false)
})

test('only the explicit progress menu selects the toolbar login picker in its own normal window', async t => {
  const menus = [], updates = [], creates = []
  let candidates = [{ id: 11, windowId: 2, incognito: false, url: pickerURL },
    { id: 12, windowId: 2, incognito: false, url: pickerURL + '#rebind' },
    { id: 13, windowId: 2, incognito: false, url: 'https://example.test/accounts.html' },
    { id: 14, windowId: 2, incognito: true, url: pickerURL },
    { id: 15, windowId: 7, incognito: false, url: pickerURL },
    { id: 16, windowId: 2, incognito: false, url: pickerURL + '?keypouch-login=refund' }]
  const runtime = { id: 'fixture', getURL: () => pickerURL, onMessage: event() }
  const chrome = { runtime, action: { onClicked: event() },
    contextMenus: { create: item => menus.push(item), onClicked: event() },
    tabs: { onRemoved: event(), query: async options => { assert.deepEqual(options, { windowId: 2 }); return candidates },
      create: async options => creates.push(options), update: async (...args) => updates.push(args) } }
  await loadToolbar(t, chrome)
  await runtime.onInstalled.emit()
  assert.deepEqual(menus.map(menu => menu.id).sort(), [helpMenu, progressMenu])
  assert(menus.every(menu => menu.contexts.length === 1 && menu.contexts[0] === 'action'))
  const helpPatterns = menus.find(menu => menu.id === helpMenu).documentUrlPatterns
  assert(helpPatterns?.length > 0)
  assert(helpPatterns.every(pattern => pattern.startsWith(helpURL)))
  const click = (id, incognito = false) => chrome.contextMenus.onClicked.emit({ menuItemId: id }, { windowId: 2, incognito })
  await click('other-menu')
  await click(helpMenu)
  await click(progressMenu, true)
  assert.deepEqual(updates, [])
  await click(progressMenu)
  assert.deepEqual(updates, [[11, { active: true }]])
  assert.deepEqual(creates, [])
  candidates = []
  await click(progressMenu)
  assert.deepEqual(creates, [{ windowId: 2, url: pickerURL, active: true }])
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
  assert.equal(await take(), false)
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
  guardRequests(t, options.onFetch)
  const controls = new Map()
  const element = key => {
    if (!controls.has(key)) controls.set(key, uiElement())
    return controls.get(key)
  }
  const runtime = { id: 'fixture', onMessage: event(), getURL: name => 'chrome-extension://fixture/' + name,
    sendMessage: async () => { const clicked = state.clicked; state.clicked = false; return clicked },
  }
  const state = {
    entry: options.entry, clicked: options.clicked ?? false, storageReads: 0, permissionChecks: 0,
    targets: [], tabUpdates: [], removedTabs: [], injections: [], storageEvents: event(), runtime,
    queries: [], helpTab: options.helpTab, helpChecks: [], helpActions: [],
    targetURL: options.targetURL || 'https://chatgpt.com/', targetWindowId: options.targetWindowId ?? 2,
    pickerActive: options.pickerActive ?? true, outcome: options.outcome || 'success',
  }
  replaceGlobal(t, 'chrome', {
    runtime,
    storage: { session: { get: async () => {
      state.storageReads++
      return { [localKey]: state.entry }
    } }, onChanged: state.storageEvents },
    permissions: {
      contains: async () => { state.permissionChecks++; return false },
      request: async () => { state.permissionChecks++; return false },
    },
    tabs: { getCurrent: async () => state.missingCurrentTab ? undefined : ({ id: 23, windowId: 2, incognito: false, active: state.pickerActive }),
      get: async id => {
        if (id === state.helpTab?.id) return state.helpTab
        if (id === state.createdHelpTab?.id) return state.createdHelpTab
        return { id, windowId: state.targetWindowId, incognito: false, url: state.targetURL }
      },
      query: async query => {
        state.queries.push(query)
        return state.helpTab && state.helpTab.windowId === query.windowId ? [state.helpTab] : []
      },
      onRemoved: event(), onActivated: event(), onDetached: event(),
      create: async args => {
        state.targets.push(args)
        if (args.url === helpURL) {
          const created = { ...helpTab, ...args, ...(state.helpTab ? { id: 43 } : {}) }
          state.createdHelpTab = created
          return created
        }
        return { id: 38 }
      },
      update: async (...args) => state.tabUpdates.push(args),
      remove: async tabId => state.removedTabs.push(tabId),
    },
    scripting: { executeScript: async ({ target, args }) => {
      if (target.tabId === state.helpTab?.id || target.tabId === state.createdHelpTab?.id) {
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
  t.after(() => assert.equal(state.permissionChecks, 0, 'unexpected website permission check'))
  const accounts = await import(new URL('accounts.js?case=' + crypto.randomUUID(), assets))
  await nextTurn()
  return { state, element, accounts }
}

test('restoring or reloading the accounts page just shows local metadata. A toolbar click in its own tab starts exactly one login', async t => {
  const { state, element, accounts } = await picker(t, { entry: source })
  assert.equal(state.targets.length, 0)
  assert.equal(accounts.startDesktopLogin(source), false)
  assert.equal(element('bound').hidden, false)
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
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.helpChecks, [])
  assert(state.injections.every(action => !action.reauthenticateSameAccount))
  assert(!state.injections.some(action => action.desktopRefund))
  assert.equal(element('status').textContent, '已确认此实例登录的是所选 ChatGPT 账号。')
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [])
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.targets.length, 1)
  assert.deepEqual(state.helpChecks, [])
})

test('a rejected code leaves the login tab available without opening Help or retrying', async t => {
  for (const outcome of ['totpRejected', 'codeRejected']) {
    await t.test(outcome, async t => {
      const { state, element } = await picker(t, { entry: source, clicked: true, outcome })
      assert.match(element('status').textContent, /已停止自动登录/)
      assert.equal(element('cancel').hidden, true)
      assert.equal(element('show-gpt').hidden, false)
      assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
      assert.deepEqual(state.helpChecks, [])
      assert.deepEqual(state.removedTabs, [])
    })
  }
})

test('the toolbar leaves an existing Help Center tab alone and can reveal the verified ChatGPT tab', async t => {
  const existing = { ...helpTab, id: 71, url: helpURL + '?source=bookmark#topics' }
  const { state, element } = await picker(t, { entry: source, clicked: true, helpTab: existing })
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.helpChecks, [])
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [])
  assert.equal(element('status').textContent, '已确认此实例登录的是所选 ChatGPT 账号。')
  assert.equal(element('show-gpt').hidden, false)
  assert.equal(element('show-gpt').textContent, '查看 ChatGPT 标签页')
  await element('show-gpt').events.click({ isTrusted: true })
  assert.deepEqual(state.tabUpdates, [[38, { active: true }]])
})

test('an explicit Help menu click on an authenticated collection leaves an actionable account picker', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  const { state, element } = await picker(t, { entry, clicked, helpTab, pickerActive: false })
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.injections, [])
  assert.deepEqual(state.helpChecks, [helpTab.id])
  assert.deepEqual(state.helpActions, [])
  assert.equal(state.storageReads, 1)
  assert.equal(element('bound').hidden, false)
  assert.match(element('status').textContent, /帮助中心已经登录/)
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [])
  const [row] = element('bound-account').children
  const [login] = row.children
  login.events.click()
  await nextTurn()
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.removedTabs, [])
})

test('a direct Help Center challenge is shown whether found before or during login', async t => {
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  for (const helpResults of [['challenge'], ['helpLogin', 'helpLogin', 'challenge']]) {
    await t.test(helpResults[0], async t => {
      const { state, element } = await picker(t, { entry: source, clicked, helpTab, helpResults, pickerActive: false })
      assert.match(element('status').textContent, /人机验证/)
      assert.equal(element('show-gpt').hidden, false)
      assert.deepEqual(state.tabUpdates, [])
      assert.deepEqual(state.targets, helpResults[0] === 'challenge' ? [] : [{ windowId: 2, url: helpURL, active: false }])
      assert.deepEqual(state.removedTabs, [])
      const target = state.createdHelpTab || helpTab
      await element('show-gpt').events.click({ isTrusted: true })
      assert.deepEqual(state.tabUpdates, [[target.id, { active: true }]])
    })
  }
})

test('an inactive Help Center tab does not take focus back when its check completes', async t => {
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  const { state, element } = await picker(t, { entry: source, clicked, helpTab: { ...helpTab, active: false }, pickerActive: false })
  assert.match(element('status').textContent, /帮助中心已经登录/)
  assert.deepEqual(state.tabUpdates, [])
})

test('a signed-out collection logs in on a new background Help tab without a ChatGPT receipt', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  // The initial check and the recheck with the selected account both see Login.
  const { state, element } = await picker(t, { entry, clicked, helpTab, helpResults: ['helpLogin', 'helpLogin', 'helpSignedIn'] })
  assert.equal(element('login-email').textContent, source.email)
  assert.deepEqual(state.targets, [{ windowId: 2, url: helpURL, active: false }])
  assert.deepEqual(state.helpChecks, [helpTab.id, state.createdHelpTab.id, state.createdHelpTab.id])
  assert.deepEqual(state.helpActions, ['helpLogin'])
  assert.deepEqual(state.injections, [])
  assert.deepEqual(state.removedTabs, [])
})

test('a Help Center tab that moved or navigated before the click was consumed cannot start a replacement login', async t => {
  const clicked = { helpPage: { tabId: helpTab.id, windowId: 2 } }
  for (const [name, changes] of [['other window', { windowId: 3 }], ['other website', { url: 'https://example.test/' }]]) {
    await t.test(name, async t => {
      const { state } = await picker(t, { entry: source, clicked, helpTab: { ...helpTab, ...changes } })
      assert.deepEqual(state.targets, [])
      assert.deepEqual(state.helpChecks, [])
      assert.deepEqual(state.injections, [])
    })
  }
})

test('a rebind click applies its one-use new address to a background child tab', async t => {
  const email = 'updated@example.test'
  const { state, element } = await picker(t, { entry: source, clicked: { rebind: true, email } })
  assert.equal(element('login-email').textContent, email)
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false, openerTabId: 23 }])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.removedTabs, [])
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

test('an explicit desktop request accepts a query marker or a marker added after the picker loads', async t => {
  await t.test('late hash', async t => {
    const { accounts } = await picker(t, { entry: source })
    assert.equal(accounts.startDesktopLogin(source), false)
    globalThis.location.hash = '#keypouch-login'
    assert.equal(await accounts.startDesktopLogin(source), true)
  })
  await t.test('query', async t => {
    const { accounts, state } = await picker(t, { entry: source, requestPageSearch: '?keypouch-login=1' })
    assert.equal(await accounts.startDesktopLogin(source), true)
    assert.equal(state.targets.length, 1)
  })
})

test('legacy request markers alone cannot start a login or expose a website handoff', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43), loginAttempt: 'a'.repeat(32) }
  const local = await import(new URL('local.js', assets))
  assert.equal(local.requestedGPTLogin, undefined)
  for (const marker of [{ requestPage: true }, { requestPageSearch: '?keypouch-login=1' }]) {
    await t.test(marker.requestPage ? 'hash' : 'query', async t => {
      const { state, element, accounts } = await picker(t, { ...marker, entry, clicked: true })
      assert.equal(accounts.startRequestedLogin, undefined)
      await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
      await nextTurn()
      assert.deepEqual(state.targets, [])
      assert.deepEqual(state.injections, [])
      assert.deepEqual(state.removedTabs, [])
      assert.equal(state.storageReads, 0)
      assert.match(element('status').textContent, /本机/)
      assert.doesNotMatch(element('status').textContent, /授权|配对/)
    })
  }
})

test('the local refund account can be read once and carries no remote login receipt', async t => {
  guardRequests(t)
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
  })
  const signed = { ...entry, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  assert.throws(() => accounts.startDesktopLogin(signed), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin({ ...entry, desktopLogin: { port: 1234, grant: 'c'.repeat(64) } }), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin({ ...entry, loginAttempt: 'a'.repeat(32) }), { code: 'login_request' })
  assert.throws(() => accounts.startDesktopLogin({ ...entry, email: '' }), { code: 'local_storage' })
  assert.equal(await accounts.startDesktopLogin(entry), true)
  await nextTurn()
  assert.equal(element('login-email').textContent, entry.email)
  assert(state.injections.some(action => action.useAccountSwitcher && action.desktopRefund))
  assert.deepEqual(state.removedTabs, [])
  assert.equal(accounts.startDesktopLogin(source), false)
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.equal(state.storageReads, 0)
  assert.equal(state.entry, source)
})

test('a local refund leaves the running login in control of the instance', async t => {
  const { state, element, accounts } = await picker(t, { requestPage: true, busy: true })
  assert.equal(await accounts.startDesktopLogin(source), 'busy')
  assert.match(element('status').textContent, /另一个窗口正在登录 GPT/)
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.removedTabs, [])
  assert.equal(state.storageReads, 0)
})

test('only explicit continuation uses the existing OpenAI password tab, without switching or making a receipt', async t => {
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const clicked = { passwordPage: { tabId: 38, windowId: 2, documentId: 'fixture-document', record } }
  const { state, element } = await picker(t, { entry, clicked, targetURL: passwordURL, outcome: 'mismatch' })
  assert.equal(element('continue-password').hidden, false)
  element('continue-password').events.click({ isTrusted: false })
  assert.deepEqual(state.injections, [])
  element('continue-password').events.click({ isTrusted: true })
  await nextTurn()
  assert.equal(element('login-email').textContent, source.email)
  assert.match(element('status').textContent, /邮箱与所选账号不同/)
  assert.equal(state.storageReads, 1)
  assert.deepEqual(state.targets, [])
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.tabUpdates, [])
  assert.ok(state.injections.every(action => !action.value))
  await state.runtime.onMessage.emit({ type: 'toolbar-click', tabId: 23 }, { id: 'fixture' })
  await nextTurn()
  assert.equal(state.storageReads, 1)
})

test('an unavailable password record or moved source window preserves the selected tab without replacement', async t => {
  const target = { tabId: 38, windowId: 2, documentId: 'fixture-document', record }
  for (const options of [
    { entry: source, clicked: { passwordPage: { ...target, record: null } } },
    { entry: { ...source, recordId: source.recordId + 1 }, clicked: { passwordPage: target } },
    { entry: source, targetWindowId: 6, clicked: { passwordPage: target } },
    { entry: source, targetURL: 'https://example.test/log-in/password', clicked: { passwordPage: target } },
    { entry: source, pickerActive: false, clicked: { passwordPage: { tabId: 38, windowId: 2 } } },
  ]) {
    await t.test(async t => {
      const { state, element } = await picker(t, { targetURL: passwordURL, ...options })
      if (!element('continue-password').hidden) element('continue-password').events.click({ isTrusted: true })
      await nextTurn()
      assert.match(element('status').textContent, /OpenAI|原页/)
      assert.deepEqual(state.tabUpdates, [])
      assert.deepEqual(state.targets, [])
      assert.deepEqual(state.injections, [])
    })
  }
})

test('a desktop login with a missing request tab does not open a tab in another window', async t => {
  const { state, element, accounts } = await picker(t, { requestPage: true, entry: source })
  state.missingCurrentTab = true
  assert.equal(await accounts.startDesktopLogin(source), false)
  assert.deepEqual(state.targets, [])
  assert.match(element('status').textContent, /无法确认本次任务所属/)
})

test('a background login result leaves the current tab selected until the user opens ChatGPT', async t => {
  const { state, element } = await picker(t, { clicked: true, entry: source, outcome: 'mismatch' })
  assert.match(element('status').textContent, /邮箱与所选账号不同/)
  assert.deepEqual(state.queries, [])
  assert.deepEqual(state.targets, [{ windowId: 2, url: 'https://chatgpt.com/', active: false }])
  assert.deepEqual(state.tabUpdates, [])
  assert.deepEqual(state.removedTabs, [])
  await element('show-gpt').events.click({ isTrusted: false })
  assert.deepEqual(state.tabUpdates, [])
  await element('show-gpt').events.click({ isTrusted: true })
  assert.deepEqual(state.tabUpdates, [[38, { active: true }]])
})

test('explicit viewing cannot select a login tab that moved to another window', async t => {
  const { state, element } = await picker(t, { clicked: true, entry: source, outcome: 'mismatch' })
  state.targetWindowId = 7
  await element('show-gpt').events.click({ isTrusted: true })
  assert.deepEqual(state.tabUpdates, [])
  assert.match(element('status').textContent, /移动到其他窗口/)
})

test('explicit viewing cannot select the task tab after the user navigates outside OpenAI', async t => {
  const { state, element } = await picker(t, { clicked: true, entry: source, outcome: 'mismatch' })
  state.targetURL = 'https://other.example.test/'
  await element('show-gpt').events.click({ isTrusted: true })
  assert.deepEqual(state.tabUpdates, [])
  assert.match(element('status').textContent, /离开 OpenAI 页面/)
})

test('the picker offers a same-tab retry without consuming the desktop request twice', async t => {
  let now = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => { now += delay; return setImmediate(fn) })
  t.mock.method(globalThis, 'clearTimeout', clearImmediate)
  const { state, element, accounts } = await picker(t, {
    requestPage: true,
    targetURL: 'https://auth.openai.com/oauth/authorize', outcome: 'signInRedirect',
  })
  assert.equal(await accounts.startDesktopLogin(source), true)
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
  assert.equal(accounts.startDesktopLogin(source), false)
  assert.equal(state.targets.length, 1)
  assert.deepEqual(state.tabUpdates, [])
})

test('missing local records explain what is missing without website authorization or selection', async t => {
  for (const clicked of [false, true]) {
    await t.test(clicked ? 'toolbar click' : 'page restored', async t => {
      const { state, element } = await picker(t, { clicked })
      assert.deepEqual(state.targets, [])
      assert.deepEqual(state.injections, [])
      assert.deepEqual(state.removedTabs, [])
      assert.match(element('status').textContent, /本机/)
      assert.doesNotMatch(element('status').textContent, /授权|选择|配对/)
    })
  }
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
})

test('without a desktop grant neither a fresh nor a legacy record contacts the website for a result', async t => {
  const legacy = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  for (const [name, entry] of [
    ['no binding', source],
    ['legacy binding', legacy],
    ['legacy binding and attempt', { ...legacy, loginAttempt: 'a'.repeat(32) }],
  ]) {
    await t.test(name, async t => {
      const { state, element } = await picker(t, { entry, clicked: true, outcome: 'password', afterPassword: 'success' })
      const credentials = await localVault.login(await localVault.account(), new AbortController().signal)
      assert.equal(credentials.attempt, undefined)
      assert.equal(credentials.loginAttempt, undefined)
      assert.equal(credentials.loginBinding, undefined)
      await waitForPicker(() => /已确认此实例登录的是所选 ChatGPT 账号/.test(element('status').textContent), 'missing ChatGPT success status')
      assert(state.injections.some(action => action.stage === 'password'))
      assert.deepEqual(state.helpChecks, [])
      assert.doesNotMatch(element('status').textContent, /同步|回填|已保存登录结果/)
    })
  }
})

async function waitForPicker(ready, message) {
  for (let i = 0; i < 100; i++) {
    if (ready()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.fail(message)
}

function waitForReceiptNotice(element) {
  return waitForPicker(() => /回填|保存登录结果|本机已标记 2FA/.test(element('status').textContent), 'missing terminal receipt message')
}

test('a login under the new email never uses the old email to claim or submit a result', async t => {
  const email = 'updated@example.test'
  const entry = { ...source, loginBinding: 'b'.repeat(32) + '.' + 'c'.repeat(43) }
  const { state, element } = await picker(t, { entry, clicked: { rebind: true, email },
    outcome: 'password', afterPassword: 'success' })
  await waitForReceiptNotice(element)
  assert(state.injections.some(action => action.email === email))
  assert(state.injections.some(action => action.stage === 'password'))
  assert.match(element('status').textContent, /未回填到原记录/)
})

test('a current desktop login saves the verified address to the local queue via only its scoped grant', async t => {
  const binding = { port: 22222, grant: 'c'.repeat(64) }
  const attempt = 'a'.repeat(32)
  const loginBinding = 'b'.repeat(32) + '.' + 'c'.repeat(43)
  const saved = { localSaved: true, supported: true }
  const savedMessage = /本机已保存登录结果，Ant 将在后台同步/
  for (const [label, outcome, expected, reply, message, extra] of [
    ['accepted', 'success', 'success', saved, savedMessage],
    ['accepted with legacy binding', 'success', 'success', saved, savedMessage, { loginBinding }],
    ['rejected', 'credentialRejected', 'rejected', saved, savedMessage, { loginBinding }],
    ['TOTP locally marked', 'totpRejected', 'totp_rejected', { localSaved: true }, /本机已标记 2FA 验证失败/],
    ['TOTP unconfirmed', 'totpRejected', 'totp_rejected', {}, /本机未确认保存登录结果/],
    ['old server', 'success', 'success', { localSaved: true }, /本机已保存登录结果，后台同步尚未确认支持/],
    ['unconfirmed', 'success', 'success', { supported: true }, /本机未确认保存登录结果/],
    ['conflict', 'success', 'success', null, /本机未确认保存登录结果/, { loginBinding, loginAttempt: 'z'.repeat(32) }],
  ]) {
    await t.test(label, async t => {
      const entry = { ...source, email: 'updated@example.test', desktopLogin: binding, ...extra }
      const calls = []
      const onFetch = async (url, init) => {
        const { method, credentials, redirect, cache, referrerPolicy } = init
        calls.push({ url, method, credentials, redirect, cache, referrerPolicy, body: JSON.parse(init.body) })
        if (calls.length === 1) return new Response(JSON.stringify({ attempt }))
        return reply ? new Response(JSON.stringify(reply)) : new Response('', { status: 409 })
      }
      const { state, element } = await picker(t, { entry, clicked: { rebind: true, email: entry.email },
        outcome: 'password', afterPassword: outcome, onFetch })
      await waitForReceiptNotice(element)
      const base = { url: receiptURL, method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' }
      const identify = { grant: binding.grant, email: entry.email }
      assert.deepEqual(calls, [{ ...base, body: identify }, { ...base, body: { ...identify, attempt, result: expected } }])
      assert.match(element('status').textContent, message)
      if (!reply?.localSaved) assert.doesNotMatch(element('status').textContent, /已标记|已保存登录结果/)
      if (expected === 'totp_rejected') assert.doesNotMatch(element('status').textContent, /同步/)
      if (!reply?.supported || !reply.localSaved) assert.deepEqual(state.removedTabs, [])
      assert(!JSON.stringify(state.injections).includes(binding.grant))
      assert(!JSON.stringify(state.injections).includes(attempt))
      assert(!JSON.stringify(state.injections).includes(loginBinding))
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
      assert.deepEqual(calls, unavailable ? [] : [receiptURL])
      assert.match(element('status').textContent, /本机未确认保存登录结果/)
      assert.equal(state.removedTabs.length, 0)
    })
  }
})
