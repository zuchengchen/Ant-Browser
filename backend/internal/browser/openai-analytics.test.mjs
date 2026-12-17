import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const assets = new URL('./builtinassets/openai-analytics/', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
const source = await readFile(new URL(manifest.background.service_worker, assets), 'utf8')
const analytics = 'https://platform.openai.com/settings/organization/analytics/overview'
const usage = 'https://platform.openai.com/settings/organization/usage'
const signIn = 'https://auth.openai.com/log-in'
const alarmName = 'refreshAnalytics'
const browserWindow = { id: 4, type: 'normal', focused: true, incognito: false }

function platformSignIn(next) {
  return 'https://platform.openai.com/login?next=' + encodeURIComponent(next)
}

function tab(id, url, options = {}) {
  return { id, url, windowId: browserWindow.id, status: 'complete', ...options }
}

function chromeEvent() {
  const listeners = []
  return {
    addListener(listener) {
      listeners.push(listener)
    },
    emit(...args) {
      for (const listener of listeners) listener(...args)
    },
  }
}

function browserFixture(initialTabs = []) {
  const windows = new Map([[browserWindow.id, browserWindow]])
  const tabs = new Map(initialTabs.map(item => [item.id, item]))
  const alarms = new Map()
  const session = {}
  const timers = new Map()
  const created = []
  const reloaded = []
  const warnings = []
  let nextTabId = 100
  let nextTimerId = 0
  const chrome = {
    runtime: { onInstalled: chromeEvent(), onStartup: chromeEvent() },
    windows: {
      onCreated: chromeEvent(),
      onRemoved: chromeEvent(),
      async getAll({ windowTypes }) {
        return [...windows.values()].filter(window => windowTypes.includes(window.type))
      },
    },
    alarms: {
      onAlarm: chromeEvent(),
      async get(name) {
        return alarms.get(name)
      },
      async create(name, settings) {
        alarms.set(name, { ...settings, name })
      },
      async clear(name) {
        return alarms.delete(name)
      },
    },
    tabs: {
      async query({ windowType }) {
        return [...tabs.values()].filter(item => windows.get(item.windowId)?.type === windowType)
      },
      async get(id) {
        if (!tabs.has(id)) throw new Error('Tab closed')
        return tabs.get(id)
      },
      async create(options) {
        created.push({ ...options })
        const item = tab(nextTabId++, options.url, { ...options, status: 'loading' })
        tabs.set(item.id, item)
        return item
      },
      async reload(id) {
        reloaded.push(id)
      },
    },
    storage: {
      session: {
        async get(key) {
          return { [key]: session[key] }
        },
        async set(values) {
          Object.assign(session, values)
        },
      },
    },
  }
  runInNewContext(source, {
    chrome,
    URL,
    console: { warn: (...args) => warnings.push(args) },
    setTimeout(callback) {
      const timerId = ++nextTimerId
      timers.set(timerId, callback)
      return timerId
    },
    clearTimeout(timerId) {
      timers.delete(timerId)
    },
  })

  async function settle() {
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(warnings, [])
  }

  return {
    alarms, chrome, created, tabs, reloaded, windows, session, settle,
    async finishStartup() {
      await settle()
      const callbacks = [...timers.values()]
      timers.clear()
      for (const callback of callbacks) callback()
      await settle()
    },
    alarm(name = alarmName) {
      chrome.alarms.onAlarm.emit({ name })
    },
  }
}

test('reuses a restored Analytics tab on install and browser startup', async () => {
  const fixture = browserFixture([tab(1, 'https://example.test/')])
  fixture.chrome.runtime.onStartup.emit()
  fixture.chrome.windows.onCreated.emit(browserWindow)
  fixture.tabs.set(2, tab(2, 'about:blank', { pendingUrl: analytics, status: 'loading' }))
  fixture.tabs.set(3, tab(3, analytics + '?range=7d'))
  await fixture.finishStartup()
  fixture.chrome.runtime.onInstalled.emit()
  await fixture.finishStartup()

  assert.deepEqual(fixture.created, [])
  assert.equal(fixture.tabs.size, 3)
  assert.equal(fixture.session.analyticsTabId, 2)
  assert.equal(fixture.alarms.get(alarmName).periodInMinutes, 5)

  fixture.tabs.set(2, tab(2, analytics))
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [2])
})

test('leaves startup tab creation to Ant even when a previous alarm fires during restore', async () => {
  const fixture = browserFixture([tab(1, 'https://example.test/')])
  const previousAlarm = { name: alarmName, periodInMinutes: 5 }
  fixture.alarms.set(alarmName, previousAlarm)
  fixture.chrome.runtime.onStartup.emit()
  fixture.chrome.windows.onCreated.emit(browserWindow)
  fixture.alarm()
  await fixture.finishStartup()

  assert.deepEqual(fixture.created, [])
  assert.deepEqual(fixture.reloaded, [])
  assert.equal(fixture.alarms.get(alarmName).periodInMinutes, 5)
  assert.notEqual(fixture.alarms.get(alarmName), previousAlarm)

  fixture.tabs.set(2, tab(2, analytics))
  fixture.alarm()
  await fixture.settle()
  assert.equal(fixture.session.analyticsTabId, 2)
  assert.deepEqual(fixture.reloaded, [2])
  assert.deepEqual(fixture.created, [])
})

test('only the five-minute alarm opens a missing Analytics tab in the background', async () => {
  const fixture = browserFixture([
    tab(1, analytics + '-other'),
    tab(2, usage + '-other'),
    tab(3, 'https://example.test' + new URL(usage).pathname),
    tab(4, platformSignIn('https://example.test' + new URL(analytics).pathname)),
    tab(5, platformSignIn(analytics + '-other')),
  ])
  fixture.chrome.runtime.onInstalled.emit()
  await fixture.finishStartup()

  assert.deepEqual(fixture.created, [])
  assert.equal(fixture.alarms.size, 1)
  assert.equal(fixture.alarms.get(alarmName).periodInMinutes, 5)
  assert.deepEqual(fixture.reloaded, [])

  fixture.alarm('unrelated')
  await fixture.settle()
  assert.deepEqual(fixture.created, [])

  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.created, [{ windowId: browserWindow.id, url: analytics, active: false }])
  assert.deepEqual(fixture.reloaded, [])

  const created = [...fixture.tabs.values()].find(item => item.url === analytics)
  created.status = 'complete'
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [created.id])
})

test('refresh skips the selected browser tab and resumes while it is in the background', async () => {
  const fixture = browserFixture([tab(1, analytics, { active: true })])
  fixture.chrome.runtime.onStartup.emit()
  await fixture.finishStartup()
  fixture.alarm()
  await fixture.settle()
  assert.equal(fixture.session.analyticsTabId, 1)
  assert.deepEqual(fixture.reloaded, [])
  assert.deepEqual(fixture.created, [])

  fixture.tabs.set(1, tab(1, analytics, { active: false }))
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [1])
})

test('reuses the Usage fallback and prefers Overview when both are open', async () => {
  const fixture = browserFixture([tab(1, usage + '?range=7d')])
  fixture.chrome.runtime.onInstalled.emit()
  await fixture.finishStartup()
  assert.equal(fixture.session.analyticsTabId, 1)

  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [1])

  fixture.tabs.set(2, tab(2, analytics))
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [1, 2])

  fixture.tabs.delete(2)
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [1, 2, 1])
  assert.deepEqual(fixture.created, [])
})

test('reuses the existing Analytics sign-in tab and resumes after it reaches Usage', async () => {
  const fixture = browserFixture([tab(1, platformSignIn(new URL(analytics).pathname))])
  fixture.chrome.runtime.onStartup.emit()
  await fixture.finishStartup()
  assert.equal(fixture.session.analyticsTabId, 1)

  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.created, [])
  assert.deepEqual(fixture.reloaded, [])

  fixture.tabs.set(1, tab(1, usage))
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.created, [])
  assert.deepEqual(fixture.reloaded, [1])
})

test('keeps a sign-in redirect and clears the alarm when only a popup remains', async () => {
  const fixture = browserFixture([tab(1, analytics)])
  fixture.chrome.runtime.onInstalled.emit()
  await fixture.finishStartup()

  const getTab = fixture.chrome.tabs.get
  fixture.chrome.tabs.get = async id => tab(id, signIn)
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.reloaded, [])
  fixture.chrome.tabs.get = getTab

  fixture.tabs.set(1, tab(1, signIn))
  fixture.alarm()
  await fixture.settle()
  assert.deepEqual(fixture.created, [])
  assert.deepEqual(fixture.reloaded, [])

  fixture.windows.delete(browserWindow.id)
  const popup = { id: 5, type: 'popup', incognito: false }
  fixture.windows.set(popup.id, popup)
  fixture.tabs.set(2, tab(2, analytics, { windowId: popup.id }))
  fixture.chrome.windows.onRemoved.emit(browserWindow.id)
  fixture.alarm()
  await fixture.settle()

  assert.equal(fixture.alarms.size, 0)
  assert.deepEqual(fixture.created, [])
  assert.deepEqual(fixture.reloaded, [])
})

test('replaces a closed Analytics tab once when alarm handlers are queued', async () => {
  const fixture = browserFixture([tab(1, analytics), tab(2, 'https://example.test/')])
  fixture.chrome.runtime.onStartup.emit()
  await fixture.finishStartup()

  fixture.tabs.delete(1)
  fixture.alarm()
  fixture.alarm()
  await fixture.settle()

  assert.deepEqual(fixture.created, [{ windowId: browserWindow.id, url: analytics, active: false }])
  assert.deepEqual(fixture.reloaded, [])
  assert.equal(fixture.tabs.size, 2)
})
