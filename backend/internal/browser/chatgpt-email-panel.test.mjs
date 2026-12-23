import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

// Supply the module imports as fixtures. No runner or browser scripts are loaded.
const source = await readFile(new URL('./builtinassets/chatgpt-email-setup/panel.js', import.meta.url), 'utf8')
const steps = ['login', 'verify', 'password', 'totp', 'sync', 'sessions', 'apps'].map(id => [id, id])
const identity = { email: 'panel@example.test', site: 'https://vault.example.test', recordId: 7 }
const record = { ...identity, rawInfo: 'fixture-private' }
const verifying = { ...identity, status: { step: 'verify', message: '验证进行中' } }
const lockName = 'antChatGPTEmailSetup'

function element() {
  return {
    dataset: {}, textContent: '', children: [],
    addEventListener(type, listener) { this[type] = listener },
    replaceChildren(...items) { this.children = items },
  }
}

async function panel({ previous, busy = false, run, failWrite = false, canFocus = true } = {}) {
  const ui = Object.fromEntries(['version', 'account', 'steps', 'status', 'start', 'show-chatgpt'].map(id => [id, element()]))
  const stored = { [lockName]: record, progress: previous }
  const writes = []
  const messages = []
  const changed = []
  let runs = 0
  const release = Promise.withResolvers()
  const locks = {
    async query() { return { held: busy ? [{ name: lockName, mode: 'exclusive' }] : [], pending: [] } },
    async request(name, options, callback) {
      assert.equal(name, lockName)
      if (busy && options.ifAvailable) return callback(null)
      if (busy) await release.promise
      const mode = options.mode || 'exclusive'
      if (mode === 'exclusive') busy = true
      try { return await callback({ name, mode }) }
      finally { if (mode === 'exclusive') busy = false }
    },
  }
  const session = {
    get: async () => ({ ...stored }),
    onChanged: { addListener: listener => changed.push(listener) },
    async set(values) {
      if (failWrite) throw new Error('Storage unavailable')
      writes.push(values.progress)
      Object.assign(stored, values)
      for (const listener of changed) listener(values, 'session')
    },
  }
  runInNewContext(source.replace(/^import .*$/gm, ''), {
    steps, setupKey: lockName, setupStatusKey: 'progress',
    normalizeSetupRecord: value => value?.email ? value : null,
    sameEmailAddress: (a, b) => a === b, readChatGPTEmailSetup: async () => record,
    stageChatGPTEmailSetup: async () => true, fetchLocalChatGPTEmailSetup: async () => null,
    releaseChatGPTEmailSetupPanel() {}, restoreChatGPTEmailSetupPanel() {},
    runChatGPTEmailSetup: async ({ onStatus }) => {
      assert.ok(busy, 'panel must own an exclusive lock')
      runs++
      await run(onStatus)
    },
    document: { getElementById: id => ui[id], createElement: element, addEventListener() {}, visibilityState: 'visible' },
    window: element(), location: { hash: '' }, navigator: { locks },
    chrome: {
      storage: { session }, tabs: { getCurrent: async () => ({ windowId: 1 }) },
      runtime: {
        getManifest: () => ({ version: 'test' }),
        async sendMessage(message) {
          messages.push({ ...message })
          assert.equal(message.type, 'chatgpt-email-setup-focus', 'progress must not be broadcast')
          return canFocus
        },
      },
    },
  }, { filename: 'panel.js' })
  await settle()
  return {
    ui, writes, messages, runs: () => runs,
    states: () => ui.steps.children.map(item => item.dataset.state),
    async unlock() { busy = false; release.resolve(); await settle() },
  }
}

test('reopening a stale verify status shows an interruption without retrying', async () => {
  const p = await panel({ previous: verifying })
  assert.match(p.ui.status.textContent, /已中断/)
  assert.equal(p.states()[1], 'interrupted')
  assert.equal(p.ui.start.disabled, false)
  assert.equal(p.ui.start.hidden, false)
  assert.equal(p.runs(), 0)
})

test('legacy status without record identity cannot restore a result or private text', async () => {
  const p = await panel({ previous: { email: record.email, status: verifying.status, steps, at: 1 } })
  assert.match(p.ui.status.textContent, /已中断/)
  assert.deepEqual(p.states(), [])
  assert.equal(p.ui.start.hidden, false)
  assert.equal(p.runs(), 0)
  const oldDone = await panel({ previous: { email: record.email, status: { step: 'done', message: '旧记录完成' } } })
  assert.doesNotMatch(oldDone.ui.status.textContent, /旧记录完成/)
})

test('another panel owns the run until its exclusive lock is released', async () => {
  const p = await panel({ previous: verifying, busy: true })
  assert.match(p.ui.status.textContent, /验证进行中/)
  assert.equal(p.states()[1], 'active')
  assert.ok(p.ui.start.hidden || p.ui.start.disabled)
  p.ui.start.click()
  await settle()
  assert.equal(p.runs(), 0)
  await p.unlock()
  assert.match(p.ui.status.textContent, /已中断/)
  assert.equal(p.states()[1], 'interrupted')
  assert.equal(p.ui.start.disabled, false)
  assert.equal(p.runs(), 0)
})

test('all seven steps finish with the supplied message and only progress is stored', async () => {
  const done = '七步演示完成'
  const p = await panel({ run: async report => {
    for (const [step] of steps) report({ step, message: step })
    report({ step: 'done', message: done })
  } })
  p.ui.start.click()
  await settle()
  assert.equal(p.runs(), 1)
  assert.deepEqual(p.messages, [])
  assert.deepEqual(p.states(), Array(7).fill('done'))
  assert.equal(p.ui.status.textContent, done)
  assert.equal(p.writes.at(-1)?.status.message, done)
  assert.deepEqual(p.writes.slice(1, -1).map(item => item.status.step), steps.map(([id]) => id))
  for (const progress of p.writes) {
    assert.deepEqual(Object.keys(progress).sort(), ['email', 'recordId', 'site', 'status'])
    assert.ok(!JSON.stringify(progress).includes(record.rawInfo))
  }
})

test('a different record with the same email does not inherit progress', async () => {
  for (const change of [{ site: 'https://another.example.test' }, { recordId: 8 }]) {
    const p = await panel({ previous: { ...verifying, ...change } })
    assert.deepEqual(p.states(), [])
    assert.equal(p.ui.start.disabled, false)
  }
})

test('a rejected storage write does not replace the last result with an old status', async () => {
  const p = await panel({ previous: verifying, failWrite: true, run: async report => {
    report({ step: 'done', message: '本地测试完成。' })
  } })
  p.ui.start.click()
  await settle()
  assert.match(p.ui.status.textContent, /本地测试完成.*未保存/)
  assert.equal(p.ui.start.disabled, false)
})

test('a later error highlights the failing step and restores the start button', async () => {
  const p = await panel({ run: async report => {
    await report({ step: 'sync', message: '第五步' })
    throw new Error('模拟错误')
  } })
  p.ui.start.click()
  await settle()
  assert.match(p.ui.status.textContent, /模拟错误/)
  assert.deepEqual(p.states().slice(0, 4), Array(4).fill('done'))
  assert.equal(p.states()[4], 'failed')
  assert.equal(p.writes.at(-1).status.failed, true)
  assert.equal(p.ui.start.hidden, false)
  assert.equal(p.ui.start.disabled, false)
  const reopened = await panel({ previous: p.writes.at(-1) })
  assert.equal(reopened.states()[4], 'failed')
  assert.match(reopened.ui.status.textContent, /模拟错误/)
  assert.equal(reopened.runs(), 0)
})

test('manual password review keeps the pending tab and step after reopening without retrying', async () => {
  const message = '请在安全设置中手动核对密码。'
  const p = await panel({ run: async report => {
    await report({ step: 'verify', message: '验证进行中', tabId: 5 })
    throw Object.assign(new Error(message), { manual: true, step: 'password', tabId: 8 })
  } })
  p.ui.start.click()
  await settle()
  assert.equal(p.runs(), 1)
  const previous = p.writes.at(-1)
  assert.equal(previous.status.failed, true)
  assert.equal(previous.status.manual, true)
  assert.equal(previous.status.step, 'password')
  assert.equal(previous.status.tabId, 8)
  const reopened = await panel({ previous })
  assert.equal(reopened.runs(), 0)
  assert.deepEqual(reopened.writes, [])
  for (const view of [p, reopened]) {
    assert.deepEqual(view.states(), ['done', 'done', 'manual', '', '', '', ''])
    assert.match(view.ui.steps.children[2].textContent, /需手动处理/)
    assert.equal(view.ui.status.textContent, message)
    assert.equal(view.ui.start.hidden, true)
    assert.equal(view.ui['show-chatgpt'].hidden, false)
    await view.ui['show-chatgpt'].click({ isTrusted: false })
    assert.deepEqual(view.messages, [])
    await view.ui['show-chatgpt'].click({ isTrusted: true })
    assert.deepEqual(view.messages, [{ type: 'chatgpt-email-setup-focus', tabId: 8 }])
  }
  const closed = await panel({ previous, canFocus: false })
  await closed.ui['show-chatgpt'].click({ isTrusted: true })
  assert.match(closed.ui.status.textContent, /已关闭/)
  assert.equal(closed.ui.start.hidden, false)
  assert.equal(closed.ui.start.disabled, false)
  assert.equal(closed.runs(), 0)
})
