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
  const file = new URL('../src/modules/keypouch/' + (name.endsWith('.tsx') ? name : name + '.ts'), import.meta.url)
  const source = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file.pathname,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const exports = {}
  const expose = name === 'main.tsx' ? '\nexports.Shell = Shell'
    : name === 'components/RecordPanel.tsx' ? '\nexports.LocalLoginNotice = LocalLoginNotice' : ''
  compileFunction(source + expose, ['exports', 'require', 'window', 'document', 'sessionStorage', 'localStorage'], { filename: file.pathname })(
    exports, key => imports[key] ?? {}, window, document, window?.sessionStorage, window?.localStorage)
  return exports
}

// The probes render no nodes. Preact still checks the root's document.
function probeRoot(t) {
  const previous = globalThis.document
  globalThis.document = {}
  const root = { childNodes: [], ownerDocument: globalThis.document }
  t.after(() => {
    act(() => render(null, root))
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })
  return root
}

test('account details discard an old website login pairing without opening an instance', async t => {
  const root = probeRoot(t)
  const key = 'keymemo-ant-create-open-pair-12-7'
  const saved = new Map([[key, 'login-gpt:obsolete']])
  const window = {
    sessionStorage: { getItem: name => saved.get(name), removeItem: name => saved.delete(name) },
    localStorage: { getItem: () => null },
  }
  const calls = []
  const api = new Proxy({}, { get: (_, action) => async () => { calls.push(action); throw Error('unexpected request') } })
  const controls = new Set()
  const jsx = (_, props) => { if (props['data-testid']) controls.add(props['data-testid']) }
  const desktop = { siteKey: name => name, desktop: () => ({ KeyDesktopLink: link => calls.push(link) }) }
  const { AntBrowser } = load('components/AntBrowser.tsx', {
    'preact/hooks': hooks, 'preact/jsx-runtime': { jsx, jsxs: jsx },
    '../api': { api, errMsg: () => 'failed', ApiError: Error }, '../desktop': desktop,
    '../antRuntime': load('antRuntime', { './desktop': desktop }),
  }, window)
  function Probe() {
    AntBrowser({ userId: 12, recordId: 7, canLoginGPT: true })
    return null
  }
  act(() => render(h(Probe), root))
  await act(settle)
  assert.equal(saved.has(key), false)
  assert.deepEqual(calls, [])
  assert(controls.has('ant-create-paired-instance'))
  assert(!controls.has('ant-login-gpt'))
})

test('batched desktop events refresh saved credentials and the current user without replacing a draft', async t => {
  const root = probeRoot(t)
  const window = { clearTimeout, setTimeout: () => 0, sessionStorage: { getItem: () => '7', removeItem() {} } }
  const me = { id: 12, username: 'reader' }
  let record = { id: 7, username: 'before', password: 'old-value', prefix: '', fields: {}, version: 1 }
  let receive, panel, currentUser, reads = 0
  let pendingFor
  const api = {
    groups: async () => [], users: async () => [], drafts: async () => [], business: async () => ({ partners: [], roles: [] }),
    records: async () => ({ total: 0, items: [] }), recordsProfit: async () => null,
    session: async () => ({ user: { ...me, username: 'updated' } }),
    record: async id => { assert.equal(id, record.id); reads++; return record },
  }
  // Exercise the real Shell and RecordPanel hooks, collecting only visible controls.
  const controls = new Map()
  const cells = []
  const jsx = (type, props) => {
    if (type === 'td') cells.push(props.children)
    if (type === RecordPanel) panel = props
    if (type?.name === 'LocalLoginNotice') pendingFor = props.id
    if (props.testid) controls.set(props.testid, props)
    if (props['data-testid']) controls.set(props['data-testid'], props)
  }
  const common = { 'preact/hooks': hooks, 'preact/jsx-runtime': { jsx, jsxs: jsx } }
  const biz = load('biz')
  const bridge = { api, ApiError: class extends Error {}, fmtTime: () => '', LOGIN_STATUSES: [] }
  const { RecordPanel } = load('components/RecordPanel.tsx', {
    ...common, '../api': bridge, '../biz': biz, './ui': { renderUsername: biz.displayUsername, copyText() {} },
    './GPTPluginGrants': { isPluginEmail: () => false },
    '../recordForm': load('recordForm', { './biz': biz }),
    '../drafts': { DraftBackup: class { update() {} dispose() {} async flush() {} } },
  }, window)
  const { Shell } = load('main.tsx', {
    ...common, './api': bridge, './biz': biz, './components/RecordPanel': { RecordPanel },
    './desktop': { siteKey: key => key, listen: (name, handler) => { assert.equal(name, 'key:change'); receive = handler } },
    './leave': { setKeyLeaveGuard() {} },
    './antRuntime': { useOpenAntRecords: () => new Set() },
    './reminders': { localReminderDay: () => 0, useKeyFieldsAndReminders: () => ({ fields: [], fieldsLoaded: true, reminders: [] }) },
  }, window)
  function Probe({ antEnabled = true }) {
    controls.clear()
    cells.length = 0
    pendingFor = undefined
    Shell({ me, antEnabled, setMe: user => { currentUser = user } })
    RecordPanel(panel)
    return null
  }
  const send = (kind, id) => receive({ kind, id, action: id ? 'update' : 'sync' })
  const savedCredentials = () => receive({ kind: 'record', id: 7, action: 'ant_sync' })
  act(() => render(h(Probe), root))
  await act(settle)
  assert.equal(controls.get('panel-title').children, 'before')
  assert.equal(controls.get('view-password').value, 'old-value')
  assert.equal(pendingFor, 7)
  act(() => render(h(Probe, { antEnabled: false }), root))
  assert.equal(pendingFor, undefined)
  act(() => render(h(Probe), root))
  record = { ...record, username: 'after', password: 'saved-value', totp_secret: 'fixture', version: 2 }
  act(() => { savedCredentials(); send('user', 12); send('record', 8); send('field', 0) })
  await act(settle)
  assert.equal(controls.get('panel-title').children, 'after')
  assert.equal(controls.get('view-password').value, 'saved-value')
  assert.equal(controls.get('view-totp-secret').value, 'fixture')
  assert.equal(currentUser.username, 'updated')
  assert.equal(reads, 2)

  act(() => controls.get('edit-record').onClick())
  assert.equal(pendingFor, undefined)
  assert.equal(controls.get('input-password').type, 'text')
  act(() => controls.get('toggle-editor-secrets').onClick())
  act(() => controls.get('input-prefix').onInput({ currentTarget: { value: 'draft' } }))
  act(() => controls.get('input-password').onInput({ currentTarget: { value: 'draft-value' } }))
  act(() => { send('record', 8); send('group', 0) })
  await act(settle)
  assert.equal(reads, 2)
  act(() => { send('record', 0); send('record', 8) })
  await act(settle)
  assert.equal(reads, 3)
  assert.ok(!controls.has('panel-notice'))
  record = { ...record, prefix: 'saved', password: 'newer-value', version: 3 }
  act(() => { savedCredentials(); send('record', 8); send('user', 13) })
  await act(settle)
  assert.equal(controls.get('input-prefix').value, 'draft')
  assert.equal(controls.get('input-password').value, 'draft-value')
  assert.equal(controls.get('panel-notice').children, '此记录已有修改，保存时会提示冲突')
  assert.equal(controls.get('input-password').type, 'password')

  await t.test('conflict values stay masked independently of the visible editor, including on retry', async () => {
    act(() => controls.get('toggle-editor-secrets').onClick())
    let saves = 0
    api.updateRecord = async () => {
      saves++
      throw Object.assign(new bridge.ApiError(), { code: 'conflict', body: { current: record } })
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      await act(async () => {
        controls.get('record-form').onSubmit({ preventDefault() {} })
        await settle()
      })
      assert.equal(saves, attempt)
      assert.equal(controls.get('input-password').type, 'text')
      const password = cells.indexOf('密码')
      assert.ok(password >= 0)
      assert.deepEqual(cells.slice(password + 1, password + 3), ['••••', '••••'])
      act(() => controls.get('toggle-conflict-secrets').onClick())
      assert.deepEqual(cells.slice(password + 1, password + 3), ['draft-value', 'newer-value'])
      act(() => controls.get('conflict-dialog').onClose())
      assert.equal(controls.get('input-password').type, 'text')
    }
  })
})

for (const operation of ['create', 'update']) {
  test(`${operation} commits locally while clipboard and draft requests are pending`, async t => {
    const root = probeRoot(t)
    const timers = new Map()
    const window = Object.assign(new EventTarget(), {
      setTimeout(callback, delay) { timers.set(callback, delay); return callback },
      clearTimeout(callback) { timers.delete(callback) },
    })
    const document = new EventTarget()
    const id = operation === 'create' ? null : 7
    const original = { id: 7, group_id: 1, username: 'before', prefix: '', fields: {}, version: 1 }
    const saved = { ...original, username: 'saved', password: 'fixture-value', version: id === null ? 1 : 2 }
    const recordPath = id === null ? '/api/records' : '/api/records/7'
    const recordMethod = id === null ? 'POST' : 'PUT'
    const recordWrite = Promise.withResolvers()
    const draftWrite = Promise.withResolvers()
    const draftDelete = Promise.withResolvers()
    const clipboard = Promise.withResolvers()
    const calls = []
    const notices = []
    const committed = []
    let pendingDraft
    const reply = data => ({ status: 200, body: JSON.stringify(data) })
    const desktop = { siteKey: value => value, desktop: () => ({
      KeyDesktopRequest: async (method, path, body) => {
        if (method === 'GET') return reply(path === recordPath ? original : [])
        if (method === recordMethod && path === recordPath) {
          calls.push('record')
          const input = JSON.parse(body)
          assert.equal(input.username, saved.username)
          assert.equal(input.password, saved.password)
          assert.equal(input.version, id === null ? undefined : original.version)
          return recordWrite.promise
        }
        assert.match(path, /^\/api\/drafts\//)
        if (method === 'PUT') {
          calls.push('draft')
          pendingDraft = { path, body: JSON.parse(body) }
          return draftWrite.promise
        }
        assert.equal(method, 'DELETE')
        assert.equal(path, pendingDraft.path)
        calls.push('cleanup')
        return draftDelete.promise
      },
    }) }
    const bridge = load('api', { './desktop': desktop }, window, document)
    bridge.setCsrf('fixture-session', 12)
    const controls = new Map()
    const jsx = (_, props) => { if (props['data-testid']) controls.set(props['data-testid'], props) }
    const biz = load('biz')
    const { RecordPanel } = load('components/RecordPanel.tsx', {
      'preact/hooks': hooks, 'preact/jsx-runtime': { jsx, jsxs: jsx },
      '../api': bridge, '../biz': biz, '../recordForm': load('recordForm', { './biz': biz }),
      '../credentialImport': { hasCredentialPrefix: () => false },
      '../drafts': load('drafts', { './desktop': desktop, './api': bridge }, window, document),
      './ui': {
        renderUsername: biz.displayUsername,
        copyText: () => { calls.push('clipboard'); return clipboard.promise },
        toast: message => notices.push(message),
      },
    }, window, document)
    function Probe() {
      controls.clear()
      RecordPanel({
        id, me: 'fixture-user', groups: [{ id: 1, name: 'fixture' }], defaultGroup: 1, fields: [],
        partners: [], refreshButton: () => null, onSaved: record => committed.push(record),
      })
      return null
    }
    act(() => render(h(Probe), root))
    await act(settle)
    if (id !== null) act(() => controls.get('edit-record').onClick())
    act(() => controls.get('input-username').onInput({ currentTarget: { value: saved.username } }))
    act(() => controls.get('input-password').onInput({ currentTarget: { value: saved.password } }))
    const [autosave] = [...timers].findLast(([, delay]) => delay === 400)
    act(autosave)
    assert.deepEqual(calls, ['draft'])

    act(() => controls.get('record-form').onSubmit({ preventDefault() {} }))
    await act(settle)
    assert.deepEqual(calls, ['draft', 'record', 'clipboard'])
    assert.deepEqual(committed, [])
    assert.deepEqual(notices, [])

    recordWrite.resolve(reply(saved))
    await act(settle)
    assert.deepEqual(committed, [saved])
    assert.deepEqual(notices, ['已保存在本机'])
    assert(controls.has('record-view'))
    assert.deepEqual(calls, ['draft', 'record', 'clipboard'])

    // A successful create changes the panel key in Shell, unmounting this editor.
    if (id === null) act(() => render(null, root))
    draftWrite.resolve(reply({
      ...pendingDraft.body, id: pendingDraft.path.split('/').at(-1), updated_at: '2026-12-24T00:00:00Z',
    }))
    await act(settle)
    assert.deepEqual(calls, ['draft', 'record', 'clipboard', 'cleanup'])
    if (id !== null) {
      act(() => controls.get('edit-record').onClick())
      act(() => controls.get('input-prefix').onInput({ currentTarget: { value: 'next edit' } }))
    }
    clipboard.resolve()
    draftDelete.resolve({ status: 204, body: '' })
    await act(settle)
    assert.deepEqual(committed, [saved])
    if (id !== null) {
      assert.equal(controls.get('input-prefix').value, 'next edit')
      assert.match(controls.get('draft-status').class, /muted/)
      assert(controls.get('draft-status').children.includes('正在保存草稿…'))
    }
  })
}

test('created and restored records open their saved details while the remounted panel is still reading', async t => {
  const root = probeRoot(t)
  const window = { clearTimeout, setTimeout: () => 0, sessionStorage: { getItem: () => null, removeItem() {} } }
  const created = { id: 7, group_id: 1, username: 'created', prefix: '', password: '', totp_secret: '', fields: {}, version: 1 }
  const edited = { ...created, username: 'restored', version: 2 }
  const draft = { id: 'saved-draft', record_id: 7, base_version: 1, form: edited, import_text: '', pending_import_notes: null }
  const detailReads = []
  const api = {
    groups: async () => [{ id: 1, name: 'fixture' }], users: async () => [], drafts: async () => [],
    business: async () => ({ partners: [], roles: [] }), records: async () => ({ total: 0, items: [] }),
    recordsProfit: async () => null, createRecord: async () => created, updateRecord: async () => edited,
    draft: async () => draft,
    record(id) {
      assert.equal(id, created.id)
      const { promise, resolve } = Promise.withResolvers()
      detailReads.push(resolve)
      return promise
    },
  }
  const controls = new Map(), panelControls = new Map()
  const biz = load('biz')
  const bridge = { api, ApiError: Error, fmtTime: () => '', LOGIN_STATUSES: [] }
  const panelJsx = (_, props) => { if (props['data-testid']) panelControls.set(props['data-testid'], props) }
  const { RecordPanel } = load('components/RecordPanel.tsx', {
    'preact/hooks': hooks, 'preact/jsx-runtime': { jsx: panelJsx, jsxs: panelJsx },
    '../api': bridge, '../biz': biz, '../recordForm': load('recordForm', { './biz': biz }),
    '../drafts': { DraftBackup: class { update() {} dispose() {} async flush() {} async finishSavedRecord() {} } },
    './ui': { renderUsername: biz.displayUsername, toast() {}, copyText() {} },
  }, window)
  const DraftsDialog = () => null
  let panel, dialog
  const shellJsx = (type, props, key) => {
    if (type === RecordPanel) panel = { props, key }
    if (type === DraftsDialog) dialog = props
    if (props['data-testid']) controls.set(props['data-testid'], props)
  }
  const { Shell } = load('main.tsx', {
    'preact/hooks': hooks, 'preact/jsx-runtime': { jsx: shellJsx, jsxs: shellJsx },
    './api': bridge, './biz': biz, './components/RecordPanel': { RecordPanel }, './components/Drafts': { DraftsDialog },
    './desktop': { siteKey: key => key, listen: () => () => {} }, './leave': { setKeyLeaveGuard() {} },
    './antRuntime': { useOpenAntRecords: () => new Set() },
    './reminders': { localReminderDay: () => 0, useKeyFieldsAndReminders: () => ({ fields: [], fieldsLoaded: true, reminders: [] }) },
  }, window)
  function PanelProbe({ props }) {
    panelControls.clear()
    RecordPanel(props)
    return null
  }
  function Probe() {
    panel = undefined
    Shell({ me: { id: 12, username: 'fixture' }, antEnabled: true })
    return panel ? h(PanelProbe, panel) : null
  }
  const submit = () => panelControls.get('record-form').onSubmit({ preventDefault() {} })
  const acknowledgeRead = record => act(async () => { detailReads.shift()(record); await settle() })
  act(() => render(h(Probe), root))
  await act(settle)
  await act(async () => controls.get('new-record').onClick())
  await act(async () => { submit(); await settle() })
  assert.equal(detailReads.length, 1)
  assert.equal(panelControls.get('panel-title').children, 'created')
  await acknowledgeRead(created)

  await act(async () => controls.get('open-drafts').onClick())
  await act(async () => dialog.onRestore(draft))
  await acknowledgeRead(created)
  await act(async () => { submit(); await settle() })
  assert.equal(detailReads.length, 1)
  assert.equal(panelControls.get('panel-title').children, 'restored')
  await acknowledgeRead(created)
  assert.equal(panelControls.get('panel-title').children, 'restored')
})

test('local sync notice accepts only presence flags and ignores late replies across refreshes and records', async t => {
  const root = probeRoot(t)
  const requests = [], listeners = new Set()
  const bridge = {
    desktop: () => ({
      KeyDesktopControl: (action, payload) => new Promise((resolve, reject) => requests.push({ action, payload, resolve, reject })),
    }),
    listen(name, receiver) {
      assert.equal(name, 'key:local-login-changed')
      listeners.add(receiver)
      return () => listeners.delete(receiver)
    },
  }
  const jsx = (_, props) => props.children.join('')
  const { LocalLoginNotice } = load('components/RecordPanel.tsx', {
    'preact/hooks': hooks, 'preact/jsx-runtime': { jsx, jsxs: jsx }, '../desktop': bridge,
  })
  let message
  function Probe({ id }) {
    message = LocalLoginNotice({ id })
    return null
  }
  const show = id => act(() => render(h(Probe, { key: id, id }), root))
  const refresh = () => { for (const notify of listeners) void notify() }
  const reply = async value => {
    requests.at(-1).resolve(JSON.stringify(value))
    await act(settle)
  }
  show(7)
  assert.equal(requests[0].action, 'localLoginStatus')
  assert.deepEqual(JSON.parse(requests[0].payload), { id: '7' })
  await reply({ hasPassword: true, hasTOTP: false })
  assert.equal(message, '本机实例已保存密码，KeyPouch 记录仍待同步。请保留当前登录。')
  refresh()
  const late = requests.at(-1)
  refresh()
  await reply({ hasPassword: false, hasTOTP: true })
  late.resolve('{}')
  await act(settle)
  assert.equal(message, '本机实例已保存 2FA，KeyPouch 记录仍待同步。请保留当前登录。')
  refresh()
  await reply({ hasPassword: true, hasTOTP: true })
  assert.match(message, /密码和 2FA/)
  refresh()
  await reply({})
  assert.equal(message, null)
  refresh()
  await reply({ hasPassword: true })
  refresh()
  const oldRecord = requests.at(-1)
  show(8)
  assert.equal(listeners.size, 1)
  assert.equal(message, null)
  assert.deepEqual(JSON.parse(requests.at(-1).payload), { id: '8' })
  await reply({})
  oldRecord.resolve('{"hasPassword":true}')
  await act(settle)
  assert.equal(message, null)
  refresh()
  await reply({ hasPassword: 'true', hasTOTP: 1 })
  assert.equal(message, null)
  refresh()
  await reply({ hasTOTP: true })
  refresh()
  requests.at(-1).reject(new Error('unavailable'))
  await act(settle)
  assert.equal(message, null)
  act(() => render(null, root))
  assert.equal(listeners.size, 0)
})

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
  const root = probeRoot(t)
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
