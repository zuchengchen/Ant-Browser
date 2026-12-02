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
const fixtureKey = (attempt) => 'sk-proj-fixture-' + String(attempt).padStart(3, '0') + '-' + 'a'.repeat(64)

function fixturePage(narrow) {
  let attempt = 0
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
    attempt += 1
    dialog.hidden = false
    const initialExpiration = narrow ? 'Select an expiration' : (attempt % 2 === 0 ? '7 days' : '1 day')
    const initialName = attempt % 3 === 0 ? 'My Test Key' : ''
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
        attempt, edits, name: field('name').value, project: field('project').textContent,
        expiration: field('project-key-expiration').value,
      })
      if (!response.ok) {
        dialog.insertAdjacentHTML('beforeend', '<p role="alert">Could not create the API key. Rate limit reached.</p>')
        return
      }
      const { key } = await response.json()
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

async function withFixture(t, { failAt = 0, narrow = false }, check) {
  const data = await mkdtemp(join(tmpdir(), 'ant-api-keys-browser-'))
  const html = fixtureHTML(narrow)
  let browser
  let exited
  let send
  const stop = () => browser?.kill('SIGTERM')
  t.signal.addEventListener('abort', stop, { once: true })
  const syntheticKeys = []
  let attempted = 0
  let closed = 0
  let visits = 0
  let fixtureError
  let initialPage

  async function fulfill({ params: { request, requestId }, sessionId }) {
    const path = new URL(request.url).pathname
    const response = (responseCode, body = '', type = 'application/json') =>
      send('Fetch.fulfillRequest', {
        requestId, responseCode, body,
        responseHeaders: [{ name: 'Content-Type', value: type }],
      }, sessionId)
    if (path === '/api-keys' && request.method === 'GET') {
      visits += 1
      return response(200, html, 'text/html; charset=utf-8')
    }
    if (path === '/favicon.ico') return response(204)
    const body = JSON.parse(request.postData || '{}')
    if (path === '/_fixture/create' && request.method === 'POST') {
      assert.equal(closed, attempted, 'a new submission needs the previous result to be saved and closed')
      assert.deepEqual(body, {
        attempt: ++attempted, edits: { name: 0, project: 0 },
        name: attempted % 3 === 0 ? 'My Test Key' : '',
        project: 'Default project', expiration: '1 day',
      })
      if (attempted === failAt) return response(429)
      const key = fixtureKey(attempted)
      syntheticKeys.push(key)
      return response(200, Buffer.from(JSON.stringify({ key })).toString('base64'))
    }
    if (path === '/_fixture/done' && request.method === 'POST') {
      assert.equal(body.attempt, attempted)
      assert.equal(closed + 1, attempted)
      const persisted = await initialPage.evaluate(
        'chrome.storage.local.get("openaiApiKeys").then(state => state.openaiApiKeys?.keys)',
      )
      assert.deepEqual(persisted, syntheticKeys, 'each key must be persisted before Done')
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
    browser = spawn(chromeBinary, [
      '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
      '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-background-timer-throttling',
      '--user-data-dir=' + data, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
    exited = new Promise((resolve) => browser.once('close', resolve))
    send = devTools(browser, onEvent)
    await send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*' }] })
    const { extensions } = await send('Extensions.getExtensions')
    const loaded = extensions.find((item) => item.path === extensionPath)
      ?? await send('Extensions.loadUnpacked', { path: extensionPath })
    return 'chrome-extension://' + loaded.id
  }

  async function resultsPage(extensionOrigin) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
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
    await command('Page.navigate', { url: extensionOrigin + '/keys.html' })
    return {
      evaluate,
      async click(id) {
        await send('Target.activateTarget', { targetId })
        const { x, y } = await evaluate(`(() => {
          const { x, y, width, height } = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect()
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
    initialPage = await resultsPage(extensionOrigin)
    await wait(() => initialPage.evaluate(`document.querySelector("#start")?.disabled === false
      && !document.querySelector("#status").textContent.includes("正在读取保存的结果")`), 'Start did not become available')
    assert.equal(visits, 0, 'opening the extension must not load the API keys page')
    await initialPage.click('start')
    await check({
      page: initialPage, extensionOrigin, wait,
      send: (...args) => send(...args),
      reopen: () => resultsPage(extensionOrigin),
      async restart() {
        await send('Browser.close')
        assert.equal(await exited, 0, 'Chromium did not shut down cleanly')
        assert.equal(await openBrowser(), extensionOrigin)
        return resultsPage(extensionOrigin)
      },
      async download(page) {
        const path = join(data, 'fixture-downloads')
        await mkdir(path)
        await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path })
        await page.click('download')
        return wait(
          () => readFile(join(path, 'openai-api-keys.txt'), 'utf8').catch(error => {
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

test('Chromium saves fifty 1-day keys in sequence, reloads them after restart and copies or exports them', { skip: unavailable, timeout: 60_000 }, async (t) => {
  await withFixture(t, {}, async ({ page, send, extensionOrigin, wait, restart, download, counts }) => {
    await wait(async () => {
      const state = await page.evaluate(`({
        tone: document.querySelector('#status')?.dataset.tone,
        text: document.querySelector('#status')?.textContent,
        canCopy: document.querySelector('#copy')?.disabled === false,
        done: document.querySelector('#start')?.matches(':not([hidden]):enabled'),
      })`)
      assert.notEqual(state.tone, 'error', state.text)
      return state.done && state.canCopy && state.text.includes('50/50') && counts().closed === 50
    }, 'Batch did not complete', 45_000)
    assert.deepEqual(counts(), { attempted: 50, closed: 50, visits: 1 })
    const expected = Array.from({ length: 50 }, (_, index) => fixtureKey(index + 1)).join('\n')
    assert.equal(await page.evaluate('document.querySelector("#keys").value'), expected)
    const persisted = await restart()
    await wait(() => persisted.evaluate('document.querySelector("#copy")?.disabled === false'), 'Saved batch was not available after restarting Chromium')
    assert.equal(await persisted.evaluate('document.querySelector("#keys").value'), expected)
    await persisted.click('copy')
    await wait(() => persisted.evaluate('document.querySelector("#notice")?.textContent.includes("已复制")'), 'Copy did not report success')
    await send('Browser.grantPermissions', { origin: extensionOrigin, permissions: ['clipboardReadWrite'] })
    const clipboard = await wait(() => persisted.evaluate('navigator.clipboard.readText()'), 'Clipboard stayed empty')
    assert.equal(clipboard, expected)
    assert.equal(await download(persisted), expected + '\n')
  })
})

test('Chromium uses the narrow layout controls and keeps the keys preceding a failed submission', { skip: unavailable, timeout: 60_000 }, async (t) => {
  await withFixture(t, { failAt: 4, narrow: true }, async ({ page, wait, reopen, counts }) => {
    await wait(() => page.evaluate('document.querySelector("#status")?.dataset.tone === "error"'), 'Submission failure was not reported', 45_000)
    assert.deepEqual(counts(), { attempted: 4, closed: 3, visits: 1 })
    const expected = Array.from({ length: 3 }, (_, index) => fixtureKey(index + 1)).join('\n')
    assert.equal(await page.evaluate('document.querySelector("#keys").value'), expected)
    const persisted = await reopen()
    await wait(() => persisted.evaluate('document.querySelector("#copy")?.disabled === false'), 'Saved partial batch was not available after reopening')
    assert.equal(await persisted.evaluate('document.querySelector("#keys").value'), expected)
  })
})
