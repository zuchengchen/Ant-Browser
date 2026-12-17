import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { requestMofaImport } from './builtinassets/mofa-import/account.js'
import readAccountEmail from './builtinassets/mofa-import/account-email.js'
import { takeToolbarPermit } from './builtinassets/mofa-import/permit.js'
import { configuredMofa } from './builtinassets/mofa-import/site.js'

const base = 'chrome-extension://abcdef/'
const importPage = base + 'import.html'
const site = 'https://mofa.example.test'
const bridgePort = 19441
const healthy = {status: 'skipped', accountId: 42, groupId: 7, inTargetGroup: true}
const permitKey = 'mofa-toolbar-permit'
const importTab = {id: 50, windowId: 4, incognito: false}
const importURL = `http://127.0.0.1:${bridgePort}/mofa/import`
const extensionDir = new URL('./builtinassets/mofa-import/', import.meta.url)
const pluginManifest = JSON.parse(await readFile(new URL('manifest.json', extensionDir), 'utf8'))

function mockGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const existing = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => {
      if (existing) Object.defineProperty(globalThis, key, existing)
      else delete globalThis[key]
    })
  }
}

function mockPermitStorage(t, permit) {
  const stored = new Map(permit ? [[permitKey, permit]] : [])
  const session = {
    async get(key) {
      assert.equal(key, permitKey)
      return stored.has(key) ? {[key]: stored.get(key)} : {}
    },
    async set(values) {
      assert.deepEqual(Object.keys(values), [permitKey])
      stored.set(permitKey, values[permitKey])
    },
    async remove(key) {
      assert.equal(key, permitKey)
      stored.delete(key)
    },
  }
  let pending = Promise.resolve()
  mockGlobals(t, {navigator: {locks: {request(name, callback) {
    assert.equal(name, permitKey)
    const result = pending.then(callback)
    pending = result.catch(() => {})
    return result
  }}}})
  return {session, stored}
}

test('the import page and toolbar show the plugin version', async () => {
  const html = await readFile(new URL('import.html', extensionDir), 'utf8')
  assert.match(html, /<h1>导入到 MOFA <span id="version"><\/span><\/h1>/)
  assert.equal(pluginManifest.version, '1.0.18')
  assert.equal(pluginManifest.background.service_worker, 'toolbar-v1-0-18.js')
  assert.equal(pluginManifest.action.default_title, '导入到 MOFA')
})

test('the MOFA site and ephemeral port come from installation config', async t => {
  let config = {site: ''}
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, base + 'site.json')
    assert.deepEqual(options, { cache: 'no-store', credentials: 'omit' })
    return Response.json(config)
  })
  mockGlobals(t, {chrome: {runtime: {getURL: path => base + path}}})
  assert.deepEqual(await configuredMofa(), {site: '', bridgePort: 0})
  config = {site: 'https://[0:0:0:0:0:0:0:1]:443', bridgePort}
  assert.deepEqual(await configuredMofa(), {site: 'https://[::1]', bridgePort})
  config = {site, bridgePort: '19441/other'}
  assert.deepEqual(await configuredMofa(), {site, bridgePort: 0})
  for (const unsafe of [
    'http://example.test',
    'https://user:secret@example.test',
    'https://mofa.example.test/admin/accounts',
    'https://example.test?private=value',
    'https://example.test#unwanted',
    'https://example.test\\',
    {},
  ]) {
    config.site = unsafe
    await assert.rejects(configuredMofa)
  }
})

test('the import only contacts the local bridge and accepts confirmed results', async t => {
  const proof = '42'.repeat(32)
  let response = Response.json({result: healthy})
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, importURL)
    assert.equal(options.method, 'POST')
    assert.equal(options.headers.Accept, 'application/x-ndjson')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.deepEqual(JSON.parse(options.body), {site, proof})
    return response
  })
  assert.deepEqual(await requestMofaImport({site, bridgePort}, proof), healthy)
  response = Response.json({error: '该实例正在导入到 MOFA，请稍候'}, {status: 409})
  await assert.rejects(requestMofaImport({site, bridgePort}, proof), /该实例正在导入到 MOFA/)
  response = Response.json({result: {...healthy, status: 'authorization_required'}})
  await assert.rejects(requestMofaImport({site, bridgePort}, proof), /未收到 Ant 的导入结果/)
  response = Response.json({result: healthy}, {status: 500})
  await assert.rejects(requestMofaImport({site, bridgePort}, proof), /未收到 Ant 的导入结果/)
  assert.equal(fetch.mock.callCount(), 4)
})

function importStream() {
  const encoder = new TextEncoder()
  let stream
  const body = new ReadableStream({start(controller) { stream = controller }})
  return {
    response: new Response(body, {headers: {'Content-Type': 'application/x-ndjson; charset=utf-8'}}),
    write(text) { stream.enqueue(typeof text === 'string' ? encoder.encode(text) : text) },
    close() { stream.close() },
  }
}

test('the import stream reports complete phase records before a result arrives', async t => {
  const stream = importStream()
  t.mock.method(globalThis, 'fetch', async () => stream.response)
  const phases = []
  const result = requestMofaImport({site, bridgePort}, '42'.repeat(32), phase => phases.push(phase))
  stream.write('{"phase":"checking"}\n{"phase":"waiting_for_o')
  await setImmediate()
  assert.deepEqual(phases, ['checking'])
  stream.write('auth"}\r\n{"phase":"saving"}\n')
  await setImmediate()
  assert.deepEqual(phases, ['checking', 'waiting_for_oauth', 'saving'])
  stream.write(JSON.stringify({result: healthy}) + '\n')
  assert.deepEqual(await result, healthy)
})

test('the import stream preserves a split UTF-8 error and rejects a stream without a result', async t => {
  let stream = importStream()
  t.mock.method(globalThis, 'fetch', async () => stream.response)
  const proof = '42'.repeat(32)
  const error = new TextEncoder().encode('{"error":"授权页已关闭"}\n')
  const failed = requestMofaImport({site, bridgePort}, proof)
  stream.write(error.slice(0, 11))
  stream.write(error.slice(11))
  await assert.rejects(failed, /授权页已关闭/)
  stream = importStream()
  const disconnected = requestMofaImport({site, bridgePort}, proof)
  stream.write('{"phase":"checking"}\n{"result":')
  stream.close()
  await assert.rejects(disconnected, /未收到 Ant 的导入结果/)
})

test('only the authorized background tab can claim its permit after the worker restarts', async t => {
  const events = {}
  const listen = name => ({addListener: listener => { events[name] = listener }})
  const launch = {windowId: 4, incognito: false}
  const created = []
  const navigated = []
  const removed = []
  const {session, stored} = mockPermitStorage(t)
  const view = {}
  view.top = view
  let currentTab = importTab
  let clock = 100
  let failNavigation = false
  let explicitlySelected = false
  t.mock.method(Date, 'now', () => clock)
  let title = ''
  mockGlobals(t, {window: view, location: {href: importPage}, chrome: {
    action: {
      onClicked: listen('action'),
      setTitle: details => { title = details.title },
    },
    extension: {inIncognitoContext: false},
    runtime: {
      getURL: path => base + path,
      getManifest: () => ({ version: pluginManifest.version }),
    },
    storage: {session},
    tabs: {
      onRemoved: listen('remove'),
      async getCurrent() { return currentTab },
      async create(options) {
        assert.deepEqual(options, {windowId: launch.windowId, url: 'about:blank', active: false})
        const id = created.length + 50
        created.push(id)
        return {...launch, id}
      },
      async update(id, options) {
        assert.ok(created.includes(id))
        assert.deepEqual(options, {url: importPage})
        assert.deepEqual(stored.get(permitKey), {tabId: id, windowId: launch.windowId, deadline: clock + 20_000})
        if (failNavigation) throw new Error('Lost tab navigation')
        navigated.push(id)
      },
      async get(id) { return {id, active: explicitlySelected, url: 'about:blank'} },
      async remove(id) { removed.push(id) },
    },
  }})
  const worker = pluginManifest.background.service_worker
  assert.equal(worker, `toolbar-v${pluginManifest.version.replaceAll('.', '-')}.js`)
  await import(new URL(worker, extensionDir).href)
  assert.equal(title, `导入到 MOFA ${pluginManifest.version}`)
  await events.action({...launch, incognito: true})
  assert.equal(created.length, 0)
  await Promise.all([events.action(launch), events.action(launch)])
  await import('./builtinassets/mofa-import/toolbar.js?restarted')
  await events.action(launch)
  assert.deepEqual(navigated, [50])
  for (const tab of [undefined, {...importTab, id: 51}, {...importTab, windowId: 9}, {...importTab, incognito: true}]) {
    currentTab = tab
    assert.equal(await takeToolbarPermit(), false)
  }
  currentTab = importTab
  assert.deepEqual(await Promise.all([takeToolbarPermit(), takeToolbarPermit()]), [true, false])
  await events.action(launch)
  currentTab = {...importTab, id: 51}
  clock += 20_001
  assert.equal(await takeToolbarPermit(), false)
  await events.action(launch)
  events.remove(52)
  currentTab = {...importTab, id: 52}
  assert.equal(await takeToolbarPermit(), false)
  assert.deepEqual(navigated, [50, 51, 52])
  failNavigation = true
  await events.action(launch)
  assert.deepEqual(removed, [53])
  assert.equal(stored.has(permitKey), false)

  explicitlySelected = true
  await events.action(launch)
  assert.deepEqual(removed, [53], 'a user-selected tab survives launch failure')
  assert.equal(stored.has(permitKey), false)
})

function mockImportPage(t, {href = importPage, incognito = false, child = false, permit = false} = {}) {
  const button = Object.assign(new EventTarget(), {hidden: true, disabled: false})
  const labels = {
    version: {textContent: ''}, site: {textContent: ''}, status: {textContent: ''},
    'show-authorization': button, 'authorization-status': {textContent: ''},
  }
  const view = {}
  view.top = child ? {} : view
  const location = {href}
  const {session} = mockPermitStorage(t, permit && {tabId: importTab.id, windowId: importTab.windowId, deadline: Date.now() + 20_000})
  const getCurrent = t.mock.fn(async () => importTab)
  const clock = {now: 100}
  mockGlobals(t, {
    window: view, document: {visibilityState: 'hidden', getElementById: id => labels[id]}, location,
    performance: {now: () => clock.now},
    history: {replaceState: (_, __, value) => { location.href = value }},
    chrome: {
      extension: {inIncognitoContext: incognito},
      runtime: {getURL: path => base + path, getManifest: () => ({ version: pluginManifest.version })},
      storage: {session}, tabs: {getCurrent},
    },
  })
  return {view, labels, button, location, getCurrent, session, clock}
}

for (const [name, options, tabReads] of [
  ['direct page or reload', {}, 1],
  ['forged marker', {href: importPage + '#ant-mofa-' + '0'.repeat(64)}, 0],
  ['incognito', {incognito: true}, 0],
  ['subframe', {child: true}, 0],
]) {
  test(`the ${name} cannot start an import`, async t => {
    const page = mockImportPage(t, options)
    const fetch = t.mock.method(globalThis, 'fetch', () => { assert.fail('unapproved page sent a fetch') })
    await import('./builtinassets/mofa-import/page.js?' + name)
    await setImmediate()
    assert.equal(page.labels.version.textContent, pluginManifest.version)
    assert.equal(page.getCurrent.mock.callCount(), tabReads)
    assert.equal(fetch.mock.callCount(), 0)
    assert.equal(page.view.antMofaClaimBridge, undefined)
    assert.match(page.labels.status.textContent, /请点击浏览器工具栏/)
    assert.equal(page.button.hidden, true)
  })
}

test('only an explicit click during this import can focus its authorization tab', async t => {
  const {view, labels, button, location} = mockImportPage(t, {permit: true})
  const stream = importStream()
  let opened, completeFocus
  const requested = new Promise(resolve => { opened = resolve })
  const focusRequests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === base + 'site.json') return Response.json({site, bridgePort})
    assert.equal(url, importURL)
    const body = JSON.parse(options.body)
    if (body.action) {
      focusRequests.push(body)
      if (focusRequests.length === 1) return new Promise(resolve => { completeFocus = resolve })
      return new Response(null, {status: 204})
    }
    opened(body.proof)
    return stream.response
  })
  const click = (trusted = true) => {
    const event = new Event('click')
    Object.defineProperty(event, 'isTrusted', {value: trusted})
    button.dispatchEvent(event)
  }
  const phase = async name => {
    stream.write(JSON.stringify({phase: name}) + '\n')
    await setImmediate()
  }
  await import('./builtinassets/mofa-import/page.js?stream-with-authorization')
  const proof = await requested
  const digest = location.href.split('#ant-mofa-')[1]
  assert.ok(view.antMofaClaimBridge(digest))
  assert.equal(button.hidden, true)
  click()
  await phase('waiting_for_oauth')
  assert.match(labels.status.textContent, /正在等待 OpenAI 授权/)
  assert.equal(button.hidden, false)
  await phase('constructor')
  assert.match(labels.status.textContent, /正在等待 OpenAI 授权/)
  await phase('logging_in')
  assert.match(labels.status.textContent, /正在 OpenAI 授权页登录本实例的 ChatGPT 账号/)
  assert.equal(button.hidden, false)
  await phase('email_entered')
  assert.equal(labels.status.textContent, '授权页已显示本实例邮箱。请核对邮箱后点击 Continue（继续）。')
  assert.equal(button.hidden, false)
  click(false)
  assert.equal(focusRequests.length, 0)
  click()
  click()
  assert.deepEqual(focusRequests, [{site, proof, action: 'focus_oauth'}])
  assert.equal(button.disabled, true)
  completeFocus(Response.json({error: '暂时无法切到授权页'}, {status: 409}))
  await setImmediate()
  assert.equal(labels['authorization-status'].textContent, '暂时无法切到授权页')
  assert.equal(button.disabled, false)
  await phase('login_required')
  assert.match(labels.status.textContent, /用本机同步的 GPT 密码登录同一账号/)
  assert.equal(button.hidden, false)
  await phase('verification_required')
  assert.match(labels.status.textContent, /完成 OpenAI 安全验证/)
  assert.equal(button.hidden, false)
  await phase('retrying_oauth')
  assert.match(labels.status.textContent, /正在重试 OpenAI 授权/)
  assert.equal(button.hidden, false)
  click()
  await setImmediate()
  assert.deepEqual(focusRequests[1], focusRequests[0])
  assert.equal(labels['authorization-status'].textContent, '')
  await phase('waiting_for_oauth')
  assert.match(labels.status.textContent, /正在等待 OpenAI 授权/)
  assert.equal(button.hidden, false)
  await phase('saving')
  assert.match(labels.status.textContent, /正在保存到 MOFA/)
  assert.equal(button.hidden, true)
  await phase('opening_billing')
  assert.match(labels.status.textContent, /正在打开 OpenAI 平台账单页/)
  assert.equal(button.hidden, false)
  await phase('billing_ready')
  assert.match(labels.status.textContent, /已打开 OpenAI 平台账单页/)
  assert.equal(button.hidden, true)
  stream.write(JSON.stringify({result: {...healthy, billing: 'opened'}}) + '\n')
  await setImmediate()
  assert.match(labels.status.textContent, /本次跳过/)
  assert.match(labels.status.textContent, /本机账号列表未确认调度状态/)
  assert.match(labels.status.textContent, /已打开 OpenAI 平台账单页/)
  assert.equal(location.href, importPage)
  click()
  assert.equal(focusRequests.length, 2)
})

test('an unavailable permit store is reported and no import starts', async t => {
  const {labels, session} = mockImportPage(t, {permit: true})
  t.mock.method(session, 'remove', async () => { throw new Error('Storage unavailable') })
  const fetch = t.mock.method(globalThis, 'fetch', () => { assert.fail('unclaimed page sent a fetch') })
  await import('./builtinassets/mofa-import/page.js?permit-storage-unavailable')
  await setImmediate()
  assert.match(labels.status.textContent, /无法确认本次 MOFA 导入的启动许可/)
  assert.equal(fetch.mock.callCount(), 0)
})

for (const expired of [false, true]) {
  test(`the permitted background page starts immediately with an ${expired ? 'expired' : 'unclaimed'} proof`, async t => {
    const {view, labels, location, getCurrent, clock} = mockImportPage(t, {permit: true})
    let settle
    const observed = new Promise(resolve => { settle = resolve })
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (url === base + 'site.json') return Response.json({site, bridgePort})
      settle(JSON.parse(options.body))
      return new Promise(resolve => { settle = resolve })
    })
    await import('./builtinassets/mofa-import/page.js?permitted=' + expired)
    const {proof} = await observed
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(proof, 'hex'))).toString('hex')
    assert.match(proof, /^[0-9a-f]{64}$/)
    assert.equal(location.href, `${importPage}#ant-mofa-${digest}`)
    assert.ok(!location.href.includes(proof))
    assert.equal(labels.site.textContent, site)
    assert.match(labels.status.textContent, /正在核对/)
    assert.equal(getCurrent.mock.callCount(), 1)
    assert.equal(fetch.mock.callCount(), 2)
    assert.ok(!view.antMofaClaimBridge('0'.repeat(64)))
    if (expired) clock.now += 20_001
    assert.equal(view.antMofaClaimBridge(digest), !expired)
    assert.ok(!view.antMofaClaimBridge(digest))
    settle(expired ? Response.json({error: '请重新发起'}, {status: 403}) : Response.json({result: healthy}))
    await setImmediate()
    assert.equal(location.href, importPage)
    assert.match(labels.status.textContent, expired ? /请重新发起/ : /本次跳过/)
  })
}

for (const [status, schedulable, message, billing] of [
  ['imported', false, '已导入账号，并加入「GPT-不降智」。该账号的 MOFA 调度当前已关闭。'],
  ['reauthorized', false, '已重新授权原账号，并确认账号在「GPT-不降智」。该账号的 MOFA 调度当前已关闭。'],
  ['group_added', false, '已将原账号加入「GPT-不降智」。该账号的 MOFA 调度当前已关闭。'],
  ['skipped', false, '已核对。账号授权有效且已在「GPT-不降智」，本次跳过。该账号的 MOFA 调度当前已关闭。'],
  ['reauthorized', true, '已重新授权原账号，并确认账号在「GPT-不降智」。该账号的 MOFA 调度已打开。'],
  ['skipped', null, '已核对。账号授权有效且已在「GPT-不降智」，本次跳过。该账号的 MOFA 调度未知。'],
  ['skipped', null, '已核对。账号授权有效且已在「GPT-不降智」，本次跳过。该账号的 MOFA 调度未知。已打开 OpenAI 平台账单页。', 'opened'],
  ['imported', true, '已导入账号，并加入「GPT-不降智」。该账号的 MOFA 调度已打开。'],
  ['imported', false, '已导入账号，并加入「GPT-不降智」。该账号的 MOFA 调度当前已关闭。请在打开的 OpenAI 账单页继续登录。', 'login_required'],
]) {
  test(`the toolbar reports ${status} with schedulable=${schedulable} billing=${billing ?? 'none'}`, async t => {
    const {labels} = mockImportPage(t, {permit: true})
    let acceptImport
    const requested = new Promise(resolve => { acceptImport = resolve })
    t.mock.method(globalThis, 'fetch', async url => {
      if (url === base + 'site.json') return Response.json({site, bridgePort})
      assert.equal(url, `http://127.0.0.1:${bridgePort}/mofa/import`)
      acceptImport()
      return Response.json({result: {...healthy, status, schedulable, billing, schedulingNotice: '调度状态已保存到本机账号列表，KeyPouch 尚未确认，请稍后更新信息。'}})
    })
    await import(`./builtinassets/mofa-import/page.js?status=${status}&schedulable=${schedulable}&billing=${billing}`)
    await requested
    await setImmediate()
    const notice = '调度状态已保存到本机账号列表，KeyPouch 尚未确认，请稍后更新信息。'
    assert.ok(labels.status.textContent.includes(notice))
    assert.equal(labels.status.textContent.replace(notice, ''), message)
  })
}

test('the shared account reader verifies one visible email within official account settings', t => {
  const view = {}
  view.top = view
  const location = {href: 'https://chatgpt.com/settings/account'}
  const text = textContent => ({nodeType: 3, textContent})
  const area = {
    closest: () => null, matches: () => false,
    getBoundingClientRect: () => ({width: 200, height: 100}),
    childNodes: [text('Email'), text('SYNTHETIC@example.test')],
  }
  mockGlobals(t, {
    window: view, location, Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    document: {title: 'Account settings', querySelector: () => null, querySelectorAll: () => [area]},
    getComputedStyle: () => ({display: 'block', visibility: 'visible', opacity: '1'}),
  })
  assert.deepEqual(readAccountEmail(), {status: 'verified', email: 'synthetic@example.test'})
  area.childNodes = [text('Email'), text('The email address linked to your account'), text('braylinaeryn605@hotmail.com')]
  assert.deepEqual(readAccountEmail(), {status: 'verified', email: 'braylinaeryn605@hotmail.com'})
  area.childNodes.push(text('邮箱'), text('another@example.test'))
  assert.deepEqual(readAccountEmail(), {status: 'ambiguous'})
  location.href = 'https://example.test/settings/account'
  assert.deepEqual(readAccountEmail(), {status: 'unavailable'})
})
