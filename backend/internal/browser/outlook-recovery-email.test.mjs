import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const assets = new URL('./builtinassets/outlook-login/', import.meta.url)
const interrupt = 'https://account.live.com/interrupt/credentialaction'
const email = 'recovery@example.test'
const chromeBinary = process.env.ANT_OUTLOOK_TEST_CHROME || process.env.CHROMIUM_BIN || 'chromium'

test('recovery autofill is registered for the Microsoft account interrupt in the top frame', async () => {
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
  const scripts = (manifest.content_scripts ?? []).filter(script => script.js.includes('recovery-email.js'))
  assert.equal(scripts.length, 1)
  assert.deepEqual(scripts[0].matches, [interrupt + '*'])
  assert.equal(scripts[0].all_frames ?? false, false)
})

// Each test page is served by CDP before DNS, using a fresh extension profile.
function devTools(browser, onEvent) {
  const pending = new Map()
  let serial = 0
  let buffer = ''
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const records = (buffer + chunk).split('\0')
    buffer = records.pop()
    for (const record of records) {
      const message = JSON.parse(record)
      if (message.method) {
        onEvent(message)
        continue
      }
      const command = pending.get(message.id)
      if (!command) continue
      pending.delete(message.id)
      if (message.error) command.reject(new Error(command.method + ': ' + message.error.message))
      else command.resolve(message.result)
    }
  })
  let closed = false
  function close() {
    closed = true
    for (const command of pending.values()) command.reject(new Error('Chromium debugger closed'))
    pending.clear()
  }
  browser.once('close', close)
  browser.stdio[3].on('error', close)
  browser.stdio[4].on('error', close)
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('Chromium debugger closed'))
    const id = ++serial
    pending.set(id, { method, resolve, reject })
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
  })
}

async function until(probe, description) {
  const deadline = Date.now() + 5_000
  do {
    if (await probe()) return
    await sleep(25)
  } while (Date.now() < deadline)
  assert.fail(description)
}

async function browserFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ant-outlook-recovery-'))
  const browser = spawn(chromeBinary, [
    '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--disable-background-timer-throttling', '--user-data-dir=' + dir, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const exited = new Promise(resolve => browser.once('close', resolve))
  t.after(async () => {
    browser.kill()
    await exited
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  let pageURL
  let html
  let interceptionError
  const unexpected = []
  const send = devTools(browser, event => {
    if (event.method !== 'Fetch.requestPaused') return
    const { requestId, request } = event.params
    const document = event.params.resourceType === 'Document' && request.method === 'GET' && request.url === pageURL
    const favicon = new URL(request.url).pathname === '/favicon.ico'
    if (!document && !favicon) unexpected.push([request.method, request.url])
    void send('Fetch.fulfillRequest', {
      requestId, responseCode: document ? 200 : favicon ? 204 : 403,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      body: document ? Buffer.from(html).toString('base64') : '',
    }, event.sessionId).catch(error => { interceptionError = error })
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://*/*' }] })
  const { id } = await send('Extensions.loadUnpacked', { path: fileURLToPath(assets) })
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async expression => {
    if (interceptionError) throw interceptionError
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  async function navigate(url) {
    await send('Page.navigate', { url }, sessionId)
    await until(() => evaluate('location.href === ' + JSON.stringify(url) + " && document.readyState === 'complete'"),
      'Test page did not finish loading')
  }
  return {
    evaluate,
    unexpected,
    async configure(address) {
      await navigate('chrome-extension://' + id + '/options.html')
      if (address === undefined) await evaluate("chrome.storage.local.remove('recoveryEmail')")
      else await evaluate('chrome.storage.local.set(' + JSON.stringify({ recoveryEmail: address }) + ')')
    },
    async show(url, markup) {
      pageURL = url
      html = markup
      await navigate(url)
      await until(() => evaluate('Array.isArray(window.events)'), 'Synthetic form did not load')
    },
  }
}

const invitation = `
  <form data-testid="messagePageViewForm">
    <h1 data-testid="title">Help protect your account</h1>
    <p>Add an email so you can safely sign in to your Microsoft account if you ever get locked out.
      <a href="#">Learn more</a></p>
    <button type="submit" data-testid="primaryButton">Add email</button>
  </form>`

function addressForm(value = '') {
  return `<form>
    <h1 data-testid="title">Add an email address</h1>
    <label for="floatingLabelInput17">Email</label>
    <input id="floatingLabelInput17" type="text" value="${value}">
    <button type="button">Back</button>
    <button type="submit" data-testid="primaryButton">Next</button>
  </form>`
}

function fixtureHTML(initial, { delayed = false } = {}) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
    <main>${delayed ? '' : initial}</main>
    <script>
      window.events = []
      document.addEventListener('click', e => {
        const button = e.target.closest('button')
        if (button) events.push(button.textContent)
      })
      document.addEventListener('submit', e => {
        e.preventDefault()
        if (e.target.dataset.testid !== 'messagePageViewForm') {
          events.push('submitted address')
          return
        }
        const main = document.querySelector('main')
        events.push('opened form')
        // The entrance can remain rendered during the change of view.
        main.append(document.createElement('span'))
        setTimeout(() => { main.innerHTML = ${JSON.stringify(addressForm())} }, 50)
      })
      for (const type of ['input', 'change']) {
        document.addEventListener(type, event => events.push(type + ':' + event.target.value))
      }
      ${delayed ? `setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(initial)} }, 50)` : ''}
    </script></html>`
}

const browserAvailable = spawnSync(chromeBinary, ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0
test('the installed Outlook extension handles the recovery email interrupt', {
  skip: browserAvailable ? false : 'Set ANT_OUTLOOK_TEST_CHROME or CHROMIUM_BIN to Chromium with CDP extension support',
  timeout: 30_000,
}, async t => {
  const browser = await browserFixture(t)
  const fieldValue = () => browser.evaluate("document.querySelector('main input')?.value")
  const events = () => browser.evaluate('window.events')
  // Drain the observer after another DOM change. None of the tests clicks Next.
  const settle = () => browser.evaluate(`new Promise(resolve => {
    document.querySelector('main').append(document.createElement('span'))
    setTimeout(resolve, 120)
  })`)

  await t.test('clicks Add email once, waits for the text field, and fills it without submitting', async () => {
    await browser.configure(email)
    await browser.show(interrupt + '?case=delayed', fixtureHTML(invitation, { delayed: true }))
    await until(async () => (await fieldValue()) === email, 'The delayed address field stayed empty')
    await settle()
    assert.deepEqual(await events(), ['Add email', 'opened form', 'input:' + email, 'change:' + email])
    // Once filled, the user's edits must keep control of the form.
    await browser.evaluate("document.querySelector('main input').value = ''")
    await settle()
    assert.equal(await fieldValue(), '')
  })

  await t.test('fills an already displayed email form without clicking either button', async () => {
    await browser.configure(email)
    await browser.show(interrupt + '?case=already-open', fixtureHTML(addressForm()))
    await until(async () => (await fieldValue()) === email, 'The already open address field stayed empty')
    await settle()
    assert.deepEqual(await events(), ['input:' + email, 'change:' + email])
  })

  const typed = 'typed-by-user@example.test'
  const challenge = `<form><h1 data-testid="title">Enter code</h1>
    <label for="code">Verification code</label><input id="code" type="text" autocomplete="one-time-code">
    <button data-testid="primaryButton" type="submit">Next</button></form>`
  for (const [reason, configured, url, initial, originalValue] of [
    ['unconfigured profile', undefined, interrupt, invitation, undefined],
    ['invalid saved address', 'no-at-sign', interrupt, invitation, undefined],
    ['different origin', email, 'https://other.example.test/interrupt/credentialaction', invitation, undefined],
    ['different Microsoft page', email, 'https://account.live.com/proofs/Add', invitation, undefined],
    ['similar interrupt path', email, interrupt + 'Other', invitation, undefined],
    ['different primary action', email, interrupt, invitation.replace('>Add email</button>', '>Continue</button>'), undefined],
    ['verification code', email, interrupt, challenge, ''],
    ['user-entered address', email, interrupt, addressForm(typed), typed],
  ]) {
    await t.test('leaves the ' + reason + ' untouched', async () => {
      await browser.configure(configured)
      await browser.show(url, fixtureHTML(initial))
      await settle()
      assert.deepEqual(await events(), [])
      assert.equal(await fieldValue(), originalValue)
    })
  }
  assert.deepEqual(browser.unexpected, [], 'Recovery autofill must not make a submission or leave the fixture')
})
