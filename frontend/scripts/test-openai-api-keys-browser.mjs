import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Run with Node 22 and Chromium supporting CDP Extensions.loadUnpacked.
const chromeBinary = process.env.CHROMIUM_BIN || 'chromium'
const extensionPath = fileURLToPath(new URL('../../backend/internal/browser/builtinassets/openai-api-keys', import.meta.url))
const origin = 'https://platform.openai.com'
const storageName = 'openaiApiKeys'
const fixtureKey = (attempt) => 'sk-proj-fixture-' + String(attempt).padStart(3, '0') + '-' + 'a'.repeat(64)

function fixturePage(narrow) {
  let forms = 0
  const open = document.querySelector('#open')
  const dialog = document.querySelector('#dialog')
  const popup = document.querySelector('#expiration-options')
  const post = (path, data) => fetch('/_fixture/' + path, {
    method: 'POST',
    body: JSON.stringify(data),
  })

  if (narrow) {
    const menu = document.querySelector('#key-actions')
    const toggle = document.querySelector('#key-actions-trigger')
    toggle.onpointerdown = event => {
      if (event.button !== 0 || event.ctrlKey) return
      menu.hidden = false
      toggle.setAttribute('aria-expanded', 'true')
    }
  }

  open.onclick = () => {
    if (narrow) {
      document.querySelector('#key-actions').hidden = true
      document.querySelector('#key-actions-trigger').setAttribute('aria-expanded', 'false')
    }
    const form = ++forms
    dialog.hidden = false
    const initialExpiration = narrow ? 'Select an expiration' : (form % 2 === 0 ? '7 days' : '1 day')
    const initialName = form % 3 === 0 ? 'My Test Key' : ''
    dialog.innerHTML = `
      <h2>Create new secret key</h2>
      <label for="name">Name</label>
      <input id="name" placeholder="My Test Key" value="${initialName}">
      <label for="project">Project</label>
      <button id="project" type="button">Default project</button>
      <label for="project-key-expiration">Expiration</label>
      <span id="expiration" tabindex="0" role="button" aria-haspopup="dialog"
          aria-controls="expiration-options" aria-expanded="false">
        <input class="sr-only" id="project-key-expiration" aria-hidden="true"
            readonly tabindex="-1" value="${initialExpiration}">
        ${narrow ? '<span class="sr-only">Expiration</span>' : ''}
        <span id="expiration-label">${initialExpiration}</span>
        ${narrow ? '' : '<span class="sr-only">Expiration</span>'}
      </span>
      <button id="submit" type="button">Create secret key</button>`
    const field = (id) => dialog.querySelector('#' + id)
    const expiration = field('expiration')
    const edits = { name: 0, project: 0 }
    field('name').oninput = () => edits.name++
    field('project').onclick = () => edits.project++
    const openExpiration = () => {
      popup.hidden = false
      expiration.setAttribute('aria-expanded', 'true')
    }
    if (narrow) {
      expiration.onpointerdown = event => {
        if (event.button === 0 && !event.ctrlKey) openExpiration()
      }
    } else {
      expiration.onclick = openExpiration
    }
    for (const option of popup.querySelectorAll('[role="option"]')) {
      option.onclick = () => {
        field('project-key-expiration').value = option.textContent
        field('expiration-label').textContent = option.textContent
        popup.hidden = true
        expiration.setAttribute('aria-expanded', 'false')
      }
    }
    field('submit').onclick = async () => {
      field('submit').disabled = true
      const response = await post('create', {
        form, edits, name: field('name').value, project: field('project').textContent,
        expiration: field('project-key-expiration').value,
      })
      if (!response.ok) {
        dialog.insertAdjacentHTML('beforeend', '<p role="alert">Could not create the API key. Rate limit reached.</p>')
        return
      }
      const { key, attempt } = await response.json()
      dialog.innerHTML = '<h2>Save your key</h2><input id="secret" readonly><button id="done">Done</button>'
      field('secret').value = key
      field('done').onclick = async () => {
        const done = await post('done', { attempt })
        if (done.ok) dialog.hidden = true
      }
    }
  }
}

function fixtureHTML(narrow) {
  const createAction = narrow ? `
  <button id="key-actions-trigger" aria-label="API key actions" aria-haspopup="menu"
      aria-controls="key-actions" aria-expanded="false">…</button>
  <div id="key-actions" role="menu" hidden>
    <div id="open" role="menuitem" tabindex="-1">Create new secret key</div>
  </div>` : '<button id="open">Create new secret key</button>'
  return Buffer.from(`<!doctype html><html lang="en"><meta charset="utf-8">
  <title>API keys</title>
  <style>
    .sr-only { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden }
    #expiration { display: inline-block; padding: 8px; cursor: pointer }
  </style>
  <body><h1>API keys</h1>
  ${createAction}
  <div id="dialog" role="dialog" aria-modal="true" hidden></div>
  <div id="expiration-options" role="dialog" hidden>
    <button role="option">1 day</button><button role="option">7 days</button>
  </div>
  <script>(${fixturePage.toString()})(${narrow})</script></body></html>`).toString('base64')
}

function devTools(browser, onEvent) {
  let serial = 0
  let buffer = ''
  let closed = false
  const pending = new Map()
  function close() {
    closed = true
    for (const { reject } of pending.values()) reject(new Error('Chromium CDP pipe closed'))
    pending.clear()
  }
  browser.once('close', close)
  browser.stdio[3].on('error', close)
  browser.stdio[4].on('error', close)
  browser.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      const command = pending.get(message.id)
      if (!command) {
        if (message.method) onEvent(message)
        continue
      }
      pending.delete(message.id)
      if (message.error) command.reject(new Error(command.method + ': ' + message.error.message))
      else command.resolve(message.result)
    }
  })
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('Chromium CDP pipe closed'))
    const id = ++serial
    pending.set(id, { method, resolve, reject })
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
  })
}

async function waitFor(check, message, signal, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(60, undefined, { signal })
  }
  assert.fail(message)
}

function setQuantity(page, value) {
  return page.evaluate(`(() => {
    const quantity = document.getElementById('quantity')
    quantity.value = ${JSON.stringify(String(value))}
    quantity.dispatchEvent(new Event('input', { bubbles: true }))
    quantity.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

function setHistoryField(page, id, value) {
  return page.evaluate(`(() => {
    const field = document.getElementById(${JSON.stringify(id)})
    field.value = ${JSON.stringify(value)}
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', {bubbles: true}))
  })()`)
}

async function withFixture(t, { rateLimitAt = [], holdAt = 0, narrow = false, blockFirstVisit = false, fastTimers = false }, check) {
  const data = await mkdtemp(join(tmpdir(), 'ant-api-keys-browser-'))
  const html = fixtureHTML(narrow)
  let browser
  let exited
  let send
  let extensionId
  let storagePage
  const stop = () => browser?.kill('SIGTERM')
  t.signal.addEventListener('abort', stop, { once: true })
  const syntheticKeys = []
  const heldSubmission = Promise.withResolvers()
  let attempted = 0
  let closed = 0
  let visits = 0
  let fixtureError

  async function readBatch() {
    // The static extension resource gives access to the test profile's storage
    // without opening the results UI or attaching to the background worker.
    storagePage ??= openPage(`chrome-extension://${extensionId}/keys.css`, true).then(async page => {
      await waitFor(() => page.evaluate('!!globalThis.chrome?.storage?.local'), 'Storage observer did not load', t.signal, 5000)
      return page
    })
    const page = await storagePage
    return page.evaluate(`chrome.storage.local.get('${storageName}').then(stored => stored.${storageName})`)
  }

  async function fulfill({ params: { request, requestId }, sessionId }) {
    const path = new URL(request.url).pathname
    const response = (responseCode, body = '', type = 'application/json') =>
      send('Fetch.fulfillRequest', {
        requestId, responseCode, body,
        responseHeaders: [{ name: 'Content-Type', value: type }],
      }, sessionId)
    if (path === '/api-keys' && request.method === 'GET') {
      visits += 1
      if (blockFirstVisit && visits === 1) {
        const blocked = Buffer.from('<!doctype html><p role="alert">Project is disabled.</p>').toString('base64')
        return response(200, blocked, 'text/html; charset=utf-8')
      }
      return response(200, html, 'text/html; charset=utf-8')
    }
    if (path === '/favicon.ico') return response(204)
    const body = JSON.parse(request.postData || '{}')
    if (path === '/_fixture/create' && request.method === 'POST') {
      assert.equal(closed, syntheticKeys.length, 'a new submission needs the previous result to be saved and closed')
      assert.ok(Number.isInteger(body.form) && body.form > 0)
      assert.deepEqual(body, {
        form: body.form, edits: { name: 0, project: 0 },
        name: body.form % 3 === 0 ? 'My Test Key' : '',
        project: 'Default project', expiration: '7 days',
      })
      const attempt = ++attempted
      if (rateLimitAt.includes(attempt)) return response(429)
      if (attempt === holdAt) await heldSubmission.promise
      const key = fixtureKey(attempt)
      syntheticKeys.push(key)
      return response(200, Buffer.from(JSON.stringify({ key, attempt })).toString('base64'))
    }
    if (path === '/_fixture/done' && request.method === 'POST') {
      assert.equal(body.attempt, attempted)
      assert.equal(closed + 1, syntheticKeys.length)
      const saved = (await readBatch())?.batches.flatMap(batch => batch.keys)
      assert.deepEqual(saved, syntheticKeys, 'each key must be persisted before Done')
      closed += 1
      return response(200)
    }
    return response(404)
  }

  function onEvent(event) {
    if (event.method === 'Fetch.requestPaused') {
      void fulfill(event).catch((error) => {
        fixtureError = error
        void send('Fetch.failRequest', { requestId: event.params.requestId, errorReason: 'BlockedByClient' }, event.sessionId)
          .catch(() => {})
      })
    }
  }

  async function openBrowser() {
    storagePage = undefined
    browser = spawn(chromeBinary, [
      '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
      '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
      ...(fastTimers ? ['--disable-background-timer-throttling'] : []),
      '--user-data-dir=' + data, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
    exited = new Promise((resolve) => browser.once('close', resolve))
    send = devTools(browser, onEvent)
    await send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*' }] })
    const { extensions } = await send('Extensions.getExtensions')
    const loaded = extensions.find((item) => item.path === extensionPath)
      ?? await send('Extensions.loadUnpacked', { path: extensionPath })
    extensionId = loaded.id
    return 'chrome-extension://' + extensionId
  }

  async function openPage(url, background = false) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', background })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const command = (method, params) => send(method, params, sessionId)
    const evaluate = async (expression) => {
      const evaluation = await command('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true,
      })
      if (evaluation.exceptionDetails) {
        throw new Error(evaluation.exceptionDetails.exception?.description || evaluation.exceptionDetails.text)
      }
      return evaluation.result.value
    }
    await command('Page.navigate', { url })
    return {
      evaluate,
      close: () => send('Target.closeTarget', { targetId }),
      click(id) { return this.clickSelector('#' + id) },
      async clickSelector(selector) {
        await send('Target.activateTarget', { targetId })
        const { x, y } = await evaluate(`(() => {
          const element = document.querySelector(${JSON.stringify(selector)})
          element.scrollIntoView({block: 'nearest'})
          const { x, y, width, height } = element.getBoundingClientRect()
          return { x: x + width / 2, y: y + height / 2 }
        })()`)
        for (const type of ['mousePressed', 'mouseReleased']) {
          await command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
        }
      },
    }
  }
  const wait = (fn, message, timeout = 5_000) => waitFor(async () => {
    if (fixtureError) throw fixtureError
    return fn()
  }, message, t.signal, timeout)
  try {
    const extensionOrigin = await openBrowser()
    const reopen = () => openPage(extensionOrigin + '/keys.html')
    const initialPage = await reopen()
    await wait(() => initialPage.evaluate(`document.querySelector("#start")?.disabled === false
      && !document.querySelector("#status").textContent.includes("正在读取保存的结果")`), 'Start did not become available')
    assert.equal(visits, 0, 'opening the extension must not load the API keys page')
    assert.equal(await initialPage.evaluate('document.querySelector("#quantity").valueAsNumber'), 50)
    await check({
      page: initialPage, extensionOrigin, wait, readBatch,
      releaseSubmission: heldSubmission.resolve,
      send: (...args) => send(...args),
      reopen,
      async restart() {
        await send('Browser.close')
        assert.equal(await exited, 0, 'Chromium did not shut down cleanly')
        assert.equal(await openBrowser(), extensionOrigin)
      },
      async closePlatform() {
        const { targetInfos } = await send('Target.getTargets')
        const tab = targetInfos.find(info => info.type === 'page' && info.url === origin + '/api-keys')
        assert.ok(tab, 'the in-flight submission needs an API Keys tab')
        await send('Target.closeTarget', { targetId: tab.targetId })
      },
      async download(page, batchId) {
        const path = join(data, 'fixture-downloads')
        await mkdir(path, { recursive: true })
        await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path })
        await page.click('download')
        return wait(
          () => readFile(join(path, `openai-api-keys-${batchId}.txt`), 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error
            return ''
          }),
          'TXT download did not finish',
        )
      },
      counts: () => ({ attempted, closed, visits }),
    })
  } finally {
    t.signal.removeEventListener('abort', stop)
    stop()
    await exited
    await rm(data, { recursive: true, force: true, maxRetries: 3 })
  }
}

const unavailable = spawnSync(chromeBinary, ['--version'], { stdio: 'ignore', timeout: 5000 }).status !== 0

test('Chromium stores two batches separately, exports the latest, and searches and copies history', { skip: unavailable, timeout: 90_000 }, async (t) => {
  await withFixture(t, { fastTimers: true, holdAt: 51 }, async ({ page, send, extensionOrigin, wait, readBatch, restart, reopen, download, counts, releaseSubmission }) => {
    await page.click('start')
    await wait(async () => {
      const state = await page.evaluate(`({
        tone: document.querySelector('#status')?.dataset.tone,
        text: document.querySelector('#status')?.textContent,
        canCopy: document.querySelector('#copy')?.disabled === false,
        done: !!document.querySelector('#start:enabled')?.getClientRects().length,
      })`)
      assert.notEqual(state.tone, 'error', state.text)
      return state.done && state.canCopy && state.text.includes('50/50') && counts().closed === 50
    }, 'Batch did not complete', 45_000)
    assert.deepEqual(counts(), { attempted: 50, closed: 50, visits: 1 })
    const first = (await readBatch()).batches[0]
    assert.equal(first.targetCount, 50)
    const expected = Array.from({ length: 50 }, (_, index) => fixtureKey(index + 1)).join('\n')
    assert.equal(await page.evaluate('document.querySelector("#keys").value'), expected)
    await restart()
    const persisted = await reopen()
    await wait(() => persisted.evaluate('document.querySelector("#copy")?.disabled === false'), 'Saved batch was not available after restarting Chromium')
    assert.equal(await persisted.evaluate('document.querySelector("#keys").value'), expected)
    assert.match(await persisted.evaluate('document.querySelector("#status").textContent'), /50\/50/)
    await persisted.click('copy')
    await wait(() => persisted.evaluate('document.querySelector("#notice")?.textContent.includes("已复制")'), 'Copy did not report success')
    await send('Browser.grantPermissions', { origin: extensionOrigin, permissions: ['clipboardReadWrite'] })
    const copied = async value => wait(async () => (await persisted.evaluate('navigator.clipboard.readText()')) === value,
      'The clipboard did not contain the selected keys')
    await copied(expected)
    assert.equal(await download(persisted, first.id), expected + '\n')
    await setQuantity(persisted, 10)
    await persisted.click('start')
    await wait(() => counts().attempted === 51, 'The second batch did not start')
    const platformTab = (await readBatch()).tabId
    // The user chooses to inspect the platform. Finishing the batch must leave that tab selected.
    await persisted.evaluate(`chrome.tabs.update(${platformTab}, {active: true})`)
    releaseSubmission()
    const appended = await wait(async () => {
      const batch = await readBatch()
      return batch?.batches.at(-1)?.targetCount === 10 && !batch.active && batch
    }, 'The second batch did not finish after ten new keys', 20_000)
    await wait(() => persisted.evaluate("chrome.alarms.get('openaiApiKeysRetry').then(alarm => !alarm)"), 'The second batch did not finish cleanup')
    assert.equal(await persisted.evaluate(`chrome.tabs.get(${platformTab}).then(tab => tab.active)`), true, 'Completion switched away from the tab the user chose')
    assert.equal(appended.batches.length, 2)
    assert.deepEqual(appended.batches[0], first)
    const latest = appended.batches[1]
    assert.notEqual(first.id, latest.id)
    assert.ok(first.createdAt > 0 && latest.createdAt >= first.createdAt)
    assert.equal(counts().attempted, 60)
    assert.equal(counts().closed, 60)
    const ten = Array.from({length: 10}, (_, i) => fixtureKey(51 + i))
    assert.deepEqual(latest.keys, ten)
    await wait(() => persisted.evaluate('document.querySelector("#status").textContent.includes("10/10")'), 'Missing custom batch progress')
    assert.equal(await persisted.evaluate('document.querySelector("#keys").value'), ten.join('\n'))
    await persisted.click('copy')
    await copied(ten.join('\n'))
    assert.equal(await download(persisted, latest.id), ten.join('\n') + '\n')

    await persisted.click('open-history')
    await setHistoryField(persisted, 'history-batch', first.id)
    assert.equal(await persisted.evaluate('document.querySelectorAll("#history-list .copy-key").length'), 50)
    await persisted.click('history-copy')
    await copied(expected)
    await setHistoryField(persisted, 'history-search', 'fixture-05')
    const filtered = [...ten.slice(0, 9), fixtureKey(50)]
    assert.equal(await persisted.evaluate('document.querySelectorAll("#history-list .copy-key").length'), filtered.length)
    await persisted.click('history-copy')
    await wait(async () => {
      const lines = (await persisted.evaluate('navigator.clipboard.readText()')).split('\n')
      return lines.length === filtered.length && filtered.every(key => lines.includes(key))
    }, 'Filtered clipboard did not match the cross-batch search')
    await setHistoryField(persisted, 'history-search', 'xture-052-')
    assert.equal(await persisted.evaluate('document.querySelectorAll("#history-list .copy-key").length'), 1)
    await persisted.clickSelector('#history-list .copy-key')
    await copied(fixtureKey(52))
    await setHistoryField(persisted, 'history-search', 'no-such-key')
    assert.equal(await persisted.evaluate('document.querySelector("#history-copy").disabled'), true)
    await setHistoryField(persisted, 'history-search', '')
    assert.equal(await persisted.evaluate('document.querySelector("#history-batch").value'), first.id)
    await persisted.click('back-current')
    assert.equal(await persisted.evaluate('document.querySelector("#keys").value'), ten.join('\n'))
    await restart()
    const reopened = await reopen()
    await wait(() => reopened.evaluate('document.querySelector("#copy")?.disabled === false'), 'Latest batch did not reopen')
    assert.equal(await reopened.evaluate('document.querySelector("#keys").value'), ten.join('\n'))
    assert.deepEqual((await readBatch()).batches, appended.batches)
  })
})

test('Chromium resumes a custom batch after temporary rate limits, closing the results tab and restarting', { skip: unavailable, timeout: 120_000 }, async (t) => {
  const rejected = [4, 9]
  const targetCount = 10
  await withFixture(t, { rateLimitAt: rejected, narrow: true, fastTimers: true }, async ({ page, wait, readBatch, restart, reopen, counts }) => {
    await setQuantity(page, targetCount)
    await page.click('start')
    const waitForRetry = attempt => wait(async () => {
      if (counts().attempted !== attempt) return false
      const batch = await readBatch()
      return batch?.retryAt > Date.now() && batch
    }, `Submission ${attempt} did not schedule a retry`, 30_000)
    const firstRetry = await waitForRetry(rejected[0])
    assert.deepEqual(counts(), { attempted: 4, closed: 3, visits: 1 })
    assert.equal(firstRetry.batches[0].targetCount, targetCount)
    assert.equal(firstRetry.pending, null, 'the rejected request should be cleared before retrying')
    assert.deepEqual(firstRetry.batches[0].keys, [1, 2, 3].map(fixtureKey))
    await page.close()
    const secondRetry = await waitForRetry(rejected[1])
    assert.deepEqual(counts(), { attempted: 9, closed: 7, visits: 2 })
    assert.equal(secondRetry.pending, null)
    assert.deepEqual(secondRetry.batches[0].keys, [1, 2, 3, 5, 6, 7, 8].map(fixtureKey))
    await restart()
    await wait(() => counts().attempted > rejected[1], 'The background worker did not resume without the results tab', 45_000)
    await wait(async () => {
      const batch = await readBatch()
      return batch?.active === false && counts().closed === targetCount
    }, 'Chromium did not automatically finish the saved batch after restarting', 75_000)
    const attempts = targetCount + rejected.length
    assert.deepEqual(counts(), { attempted: attempts, closed: targetCount, visits: 3 })
    const expected = Array.from({ length: attempts }, (_, index) => index + 1)
      .filter(attempt => !rejected.includes(attempt)).map(fixtureKey)
    const final = await readBatch()
    assert.equal(final.batches.length, 1)
    assert.equal(final.batches[0].id, firstRetry.batches[0].id)
    assert.deepEqual(final.batches[0].keys, expected)
    const persisted = await reopen()
    await wait(() => persisted.evaluate('document.querySelector("#copy")?.disabled === false'), 'The resumed batch was not available after reopening')
    assert.equal(await persisted.evaluate('document.querySelector("#quantity").valueAsNumber'), targetCount)
    assert.equal(await persisted.evaluate('document.querySelector("#keys").value'), expected.join('\n'))
  })
})

test('upgrading a legacy instance preserves earlier keys and the latest batch boundary', { skip: unavailable, timeout: 40_000 }, async t => {
  await withFixture(t, {}, async ({page, restart, reopen, readBatch, wait, counts}) => {
    const earlier = [101, 102, 103].map(fixtureKey)
    const latest = [104, 105].map(fixtureKey)
    const legacy = {keys: [...earlier, ...latest], offset: earlier.length, active: false}
    await page.evaluate(`chrome.storage.local.set({${storageName}: ${JSON.stringify(legacy)}})`)
    await restart()
    const restored = await reopen()
    await wait(() => restored.evaluate('document.querySelector("#copy")?.disabled === false'), 'Migrated results did not reopen')
    assert.equal(await restored.evaluate('document.querySelector("#keys").value'), latest.join('\n'))
    assert.match(await restored.evaluate('document.getElementById("status").textContent'), /2\/50/)
    await restored.click('open-history')
    await setHistoryField(restored, 'history-batch', 'legacy-history')
    assert.equal(await restored.evaluate('document.querySelectorAll("#history-list .copy-key").length'), earlier.length)
    const state = await wait(async () => {
      const record = await readBatch()
      return Array.isArray(record?.batches) && record
    }, 'The old extension record was not migrated')
    assert.deepEqual(state.batches.map(b => b.keys), [earlier, latest])
    assert.ok(state.batches.every(b => b.createdAt === null))
    assert.deepEqual(counts(), { attempted: 0, closed: 0, visits: 0 })
  })
})

test('Chromium rejects invalid quantities and keeps an unconfirmed submission after its tab closes', { skip: unavailable, timeout: 60_000 }, async (t) => {
  await withFixture(t, { holdAt: 4, fastTimers: true }, async ({ page, wait, readBatch, closePlatform, counts }) => {
    for (const invalid of ['', '0', '1.5', String(Number.MAX_SAFE_INTEGER + 1)]) {
      await setQuantity(page, invalid)
      await page.click('start')
      assert.ok(!(await readBatch())?.active, 'Invalid quantity started a batch: ' + invalid)
    }
    assert.deepEqual(counts(), { attempted: 0, closed: 0, visits: 0 })
    await setQuantity(page, 51)
    await page.click('start')
    await wait(() => counts().attempted === 4, 'The in-flight submission did not start', 25_000)
    const submitted = await readBatch()
    assert.ok(submitted.pending)
    assert.equal(submitted.batches[0].targetCount, 51)
    const expected = [1, 2, 3].map(fixtureKey)
    assert.deepEqual(submitted.batches[0].keys, expected)
    await closePlatform()
    const paused = await wait(async () => {
      const batch = await readBatch()
      return batch?.paused && batch
    }, 'The interrupted submission was not paused', 25_000)
    assert.equal(paused.pending, submitted.pending)
    assert.deepEqual(paused.batches, submitted.batches)
    assert.deepEqual(counts(), { attempted: 4, closed: 3, visits: 1 })
    await wait(() => page.evaluate('document.querySelector("#resume")?.matches(":not([hidden]):enabled")'), 'The paused batch did not expose a continue control')
    assert.equal(await page.evaluate('document.querySelector("#keys").value'), expected.join('\n'))
    const other = await page.evaluate("chrome.tabs.create({url: 'about:blank', active: true}).then(tab => tab.id)")
    await page.evaluate('document.getElementById("finish").click()')
    await wait(async () => !(await readBatch()).active, 'Finish did not end the paused batch')
    assert.equal(await page.evaluate(`chrome.tabs.get(${other}).then(tab => tab.active)`), true)
  })
})

test('Chromium starts and resumes in the background and preserves the foreground tab through completion', { skip: unavailable, timeout: 60_000 }, async t => {
  await withFixture(t, { blockFirstVisit: true, holdAt: 1 }, async ({ page, wait, readBatch, counts, releaseSubmission }) => {
    const results = await page.evaluate('chrome.tabs.getCurrent()')
    const activeTab = () => page.evaluate(`chrome.tabs.query({active: true, windowId: ${results.windowId}}).then(([tab]) => tab.id)`)
    await readBatch()
    await page.evaluate(`globalThis.fixtureActivations = []
      globalThis.fixtureWindowFocus = []
      chrome.tabs.onActivated.addListener(({tabId, windowId}) => {
        if (windowId === ${results.windowId}) fixtureActivations.push(tabId)
      })
      chrome.windows.onFocusChanged.addListener(windowId => {
        if (windowId >= 0) fixtureWindowFocus.push(windowId)
      })`)
    const otherTab = await page.evaluate(`chrome.tabs.create({windowId: ${results.windowId}, url: 'about:blank', active: false}).then(tab => tab.id)`)

    // Exercise the initiating window ID even when another window has focus before the worker opens its tab.
    const openUserWindow = () => page.evaluate("chrome.windows.create({url: 'about:blank', focused: true}).then(win => win.id)")
    const otherWindow = await openUserWindow()
    const focusedWindow = () => page.evaluate('chrome.windows.getLastFocused().then(win => win.id)')
    await wait(async () => (await focusedWindow()) === otherWindow, 'User window did not receive focus')
    await setQuantity(page, 2)
    await page.evaluate('document.getElementById("start").click()')
    const paused = await wait(async () => {
      const batch = await readBatch()
      return batch?.paused && batch
    }, 'The unavailable fixture project did not pause the batch', 10_000)
    const platform = await page.evaluate(`chrome.tabs.get(${paused.tabId})`)
    assert.equal(platform.windowId, results.windowId)
    assert.equal(platform.active, false, 'Starting activated the platform tab')
    assert.equal(await activeTab(), results.id)
    assert.equal(await focusedWindow(), otherWindow, 'Starting took focus from the other window')
    assert.ok((await page.evaluate('fixtureWindowFocus')).every(id => id === otherWindow), 'Starting briefly focused the initiating window')

    await page.evaluate(`chrome.tabs.reload(${platform.id})`)
    await wait(() => counts().visits === 2, 'The project did not become available')
    await page.evaluate(`chrome.windows.remove(${otherWindow})`)
    await wait(async () => (await focusedWindow()) === results.windowId, 'The user did not return to the results window')
    await page.click('resume')
    await wait(() => counts().attempted === 1, 'Resuming did not submit in the background', 15_000)
    assert.equal(await activeTab(), results.id, 'Resuming activated a different tab')
    const visibility = await page.evaluate(`chrome.scripting.executeScript({
      target: {tabId: ${platform.id}}, func: () => document.visibilityState
    }).then(([step]) => step.result)`)
    assert.equal(visibility, 'hidden')
    assert.ok((await page.evaluate('fixtureActivations')).every(id => id === results.id), 'The worker briefly activated another tab')

    await page.evaluate(`chrome.tabs.update(${otherTab}, {active: true})`)
    await wait(() => page.evaluate(`fixtureActivations.includes(${otherTab})`), 'User tab switch was not observed')
    const foregroundWindow = await openUserWindow()
    await wait(() => page.evaluate(`fixtureWindowFocus.at(-1) === ${foregroundWindow}`), 'User window switch was not observed')
    assert.equal(await focusedWindow(), foregroundWindow)
    const focusEventCount = await page.evaluate('fixtureWindowFocus.length')
    releaseSubmission()
    await wait(async () => !(await readBatch()).active && counts().closed === 2, 'Hidden platform tab did not finish both keys', 25_000)
    await wait(() => page.evaluate("chrome.alarms.get('openaiApiKeysRetry').then(alarm => !alarm)"), 'The worker did not finish cleanup')
    const activations = await page.evaluate('fixtureActivations')
    assert.deepEqual(activations.slice(activations.indexOf(otherTab)), [otherTab], 'Batch execution or completion changed the active tab')
    assert.equal(await activeTab(), otherTab)
    assert.equal(await focusedWindow(), foregroundWindow, 'Completion took focus from the other window')
    assert.ok((await page.evaluate(`fixtureWindowFocus.slice(${focusEventCount})`)).every(id => id === foregroundWindow), 'The worker briefly activated another window')
    assert.deepEqual((await readBatch()).batches[0].keys, [1, 2].map(fixtureKey))
  })
})
