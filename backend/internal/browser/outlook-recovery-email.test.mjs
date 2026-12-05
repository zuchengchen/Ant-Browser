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
const outlookMail = 'https://outlook.live.com/mail/?prompt=select_account'
const microsoftAuthorize = 'https://login.live.com/oauth20_authorize.srf?uaid=fixture&opid=fixture'
const email = 'binginingbot3@gmail.com'
const previousEmail = 'previous-recovery@example.test'
const chromeBinary = process.env.ANT_OUTLOOK_TEST_CHROME || process.env.CHROMIUM_BIN || 'chromium'

test('recovery autofill is registered for the Microsoft account interrupt in the top frame', async () => {
  const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
  const scripts = (manifest.content_scripts ?? []).filter(script => script.js.includes('recovery-email.js'))
  assert.equal(scripts.length, 1)
  assert.deepEqual(scripts[0].matches, [interrupt + '*'])
  assert.equal(scripts[0].all_frames ?? false, false)
  assert.equal(scripts[0].run_at, 'document_start')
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
  let expectedMailFrame
  let interceptionError
  let extensionOrigin
  const parserScript = 'https://account.live.com/outlook-test-parser.js'
  let whileParsing
  const contentWorlds = new Map()
  const unexpected = []
  const send = devTools(browser, event => {
    if (event.method === 'Runtime.executionContextCreated') {
      const context = event.params.context
      if (context.origin === extensionOrigin && context.auxData?.type === 'isolated') {
        contentWorlds.set(event.sessionId, context.id)
      }
      return
    }
    if (event.method !== 'Fetch.requestPaused') return
    const { requestId, request } = event.params
    if (whileParsing && event.params.resourceType === 'Script' && request.url === parserScript) {
      const run = whileParsing
      whileParsing = undefined
      void run().then(() => send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: '',
      }, event.sessionId)).catch(error => { interceptionError = error })
      return
    }
    const document = event.params.resourceType === 'Document' && request.method === 'GET' && request.url === pageURL
    if (document) pageURL = undefined
    const inbox = request.url === outlookMail && request.method === 'GET' && event.params.resourceType === 'Document' &&
      expectedMailFrame !== undefined && event.params.frameId === expectedMailFrame
    if (inbox) expectedMailFrame = undefined
    const favicon = new URL(request.url).pathname === '/favicon.ico'
    if (!document && !inbox && !favicon) unexpected.push([request.method, request.url])
    void send('Fetch.fulfillRequest', {
      requestId, responseCode: document || inbox ? 200 : favicon ? 204 : 403,
      responseHeaders: [
        { name: 'Content-Type', value: 'text/html; charset=utf-8' },
        { name: 'Cache-Control', value: 'no-store' },
      ],
      body: Buffer.from(document ? html : inbox ? '<link rel="icon" href="data:,"><main id="fixture-inbox">Outlook</main>' : '').toString('base64'),
    }, event.sessionId).catch(error => {
      // Closing the previous tab can cancel its outstanding favicon request before CDP answers.
      if (!favicon || !error.message.includes('Invalid InterceptionId')) {
        interceptionError = new Error(request.method + ' ' + new URL(request.url).pathname + ' ' + error.message)
      }
    })
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: 'http://*/*' }, { urlPattern: 'https://*/*' }] })
  const { id } = await send('Extensions.loadUnpacked', { path: fileURLToPath(assets) })
  extensionOrigin = 'chrome-extension://' + id
  async function newTab() {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    return { targetId, sessionId }
  }
  const settingsTab = await newTab()
  const pages = []
  const evaluate = async (expression, tab = pages.at(-1), contextId) => {
    if (interceptionError) throw interceptionError
    const result = await send('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true }, tab.sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  async function navigate(url, tab) {
    await evaluate('window.previousTestDocument = true', tab)
    await send('Page.navigate', { url }, tab.sessionId)
    await until(() => evaluate('location.href === ' + JSON.stringify(url) +
      " && document.readyState === 'complete' && !window.previousTestDocument", tab), 'Test page did not finish loading')
  }
  const activate = tab => send('Target.activateTarget', { targetId: tab.targetId })
  async function newPage() {
    const page = await newTab()
    pages.push(page)
    await activate(page)
    page.tabId = await evaluate('chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => tab.id)', settingsTab)
    return page
  }
  async function attachPopup(opener) {
    let target
    await until(async () => {
      const { targetInfos } = await send('Target.getTargets')
      target = targetInfos.find(info => info.type === 'page' && info.openerId === opener.targetId)
      return target
    }, 'Next did not open a related popup')
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    const popup = { targetId: target.targetId, sessionId }
    pages.push(popup)
    await activate(popup)
    const sourceWindow = await evaluate('chrome.tabs.get(' + opener.tabId + ').then(tab => tab.windowId)', settingsTab)
    const children = await evaluate('chrome.tabs.query({}).then(tabs => tabs.filter(tab => tab.openerTabId === ' +
      opener.tabId + ').map(tab => ({ id: tab.id, windowId: tab.windowId })))', settingsTab)
    assert.equal(children.length, 1, 'Chromium must identify the login tab as the opener')
    assert.notEqual(children[0].windowId, sourceWindow, 'The popup must open in a separate browser window')
    assert.equal(await evaluate('window.opener !== null', popup), true)
    popup.tabId = children[0].id
    return popup
  }
  async function openSettings() {
    await activate(settingsTab)
    await navigate(extensionOrigin + '/options.html', settingsTab)
    await until(() => evaluate("!document.querySelector('#controls').disabled", settingsTab), 'Options did not load')
  }
  async function click(selector, tab = pages.at(-1)) {
    const point = await evaluate(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`, tab)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, tab.sessionId)
    }
  }
  await openSettings()
  const workerURL = await evaluate('chrome.runtime.getURL(chrome.runtime.getManifest().background.service_worker)', settingsTab)
  await evaluate("chrome.runtime.sendMessage({ type: 'outlook-login-ready' }).catch(() => {})", settingsTab)
  let workerTarget
  await until(async () => {
    const { targetInfos } = await send('Target.getTargets')
    workerTarget = targetInfos.find(target => target.type === 'service_worker' && target.url === workerURL)
    return workerTarget
  }, 'The installed Outlook worker did not start')
  const worker = await send('Target.attachToTarget', { targetId: workerTarget.targetId, flatten: true })
  const saveSettings = settings => evaluate('chrome.storage.local.set(' + JSON.stringify(settings) + ')', settingsTab)
  function serveDocument(url, markup) {
    pageURL = url
    html = markup
  }
  return {
    evaluate,
    unexpected,
    saveSettings,
    settingsTab,
    openSettings,
    click,
    activate,
    newPage,
    attachPopup,
    serveDocument,
    async expectInbox(tab) {
      assert.equal(expectedMailFrame, undefined)
      const { frameTree } = await send('Page.getFrameTree', {}, tab.sessionId)
      expectedMailFrame = frameTree.frame.id
    },
    async waitForInbox(tab) {
      await until(() => evaluate('location.href === ' + JSON.stringify(outlookMail) +
        " && document.getElementById('fixture-inbox') !== null", tab), 'The expected tab did not open the official mail entry point')
      assert.equal(expectedMailFrame, undefined, 'The test must observe the one allowed mailbox GET')
    },
    sendRecoveryNext(tab, address = email, sender = worker) {
      const message = { type: 'outlook-login-recovery-next', email: address }
      return evaluate('chrome.tabs.sendMessage(' + tab.tabId + ', ' + JSON.stringify(message) + ', { frameId: 0 })', sender)
    },
    input: (method, params) => send('Input.' + method, params, pages.at(-1).sessionId),
    async watchCodeReads(tab = pages.at(-1)) {
      await send('Runtime.enable', {}, tab.sessionId)
      await until(() => contentWorlds.has(tab.sessionId), 'Recovery content script context did not load')
      const inExtension = expression => evaluate(expression, tab, contentWorlds.get(tab.sessionId))
      // Page scripts and extension scripts have separate prototypes. Count only extension reads.
      await inExtension(`(() => {
        window.verificationValueReads = 0
        const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
        Object.defineProperty(HTMLInputElement.prototype, 'value', { ...descriptor, get() {
          if (this.autocomplete === 'one-time-code') window.verificationValueReads++
          return descriptor.get.call(this)
        } })
      })()`)
      return () => inExtension('window.verificationValueReads')
    },
    async configure(address, autoClickRecoveryNext, loginAddress = '') {
      for (const tab of pages.splice(0)) await send('Target.closeTarget', { targetId: tab.targetId })
      expectedMailFrame = undefined
      await evaluate('chrome.storage.session.set(' + JSON.stringify({ outlookRecoveryNextEmail: loginAddress }) + ')', settingsTab)
      await evaluate("chrome.storage.local.remove(['recoveryEmail', 'autoClickRecoveryNext'])", settingsTab)
      await saveSettings({ recoveryEmail: address, autoClickRecoveryNext })
      return newPage()
    },
    async show(url, markup, tab = pages.at(-1), beforeDOMReady) {
      serveDocument(url, markup)
      let earlyError
      if (beforeDOMReady) {
        // A parser-blocking script leaves the real content script running while the document is still loading.
        html = html.replace('<main>', '<script>window.parserStarted = true</script><script src="' + parserScript + '"></script><main>')
        whileParsing = async () => {
          try {
            await until(() => evaluate("window.parserStarted && document.readyState === 'loading'", tab), 'Parser did not pause')
            await beforeDOMReady()
          } catch (error) { earlyError = error }
        }
      }
      await navigate(url, tab)
      if (earlyError) throw earlyError
      await until(() => evaluate('Array.isArray(window.events)', tab), 'Synthetic form did not load')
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

const nextButton = (attributes = '') => `<button type="submit" data-testid="primaryButton" ${attributes}>Next</button>`

function addressForm(value = '', actions = nextButton()) {
  return `<form id="recovery-form">
    <h1 data-testid="title">Add an email address</h1>
    <label for="floatingLabelInput17">Email</label>
    <input id="floatingLabelInput17" type="text" value="${value}">
    <button type="button">Back</button>
    ${actions}
  </form>`
}

const challenge = `<form><h1 data-testid="title">Enter code</h1>
  <label for="code">Verification code</label><input id="code" type="text" autocomplete="one-time-code">
  ${nextButton()}</form>`

const terminalError = '<h1 data-testid="title">Something went wrong.</h1>'
function errorPageURL(ru = microsoftAuthorize) {
  return interrupt + '?' + new URLSearchParams({ mkt: 'EN-US', uiflavor: 'web', client_id: 'fixture-client', ru })
}

function fixtureHTML(initial, { delayed = false, afterSubmit } = {}) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><link rel="icon" href="data:,">
    <main>${delayed ? '' : initial}</main>
    <script>
      window.events = []
      window.submittedValues = []
      window.trustedClicks = []
      document.addEventListener('click', e => {
        const button = e.target.closest('button')
        if (button) {
          events.push(button.textContent)
          if (e.isTrusted) trustedClicks.push(button.textContent)
        }
      })
      document.addEventListener('submit', e => {
        e.preventDefault()
        if (e.target.dataset.testid !== 'messagePageViewForm') {
          events.push('submitted address')
          submittedValues.push(e.target.querySelector('input')?.value ?? null)
          ${afterSubmit === undefined ? '' : `document.querySelector('main').innerHTML = ${JSON.stringify(afterSubmit)}`}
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
  timeout: 45_000,
}, async t => {
  const browser = await browserFixture(t)
  const fieldValue = tab => browser.evaluate("document.querySelector('main input')?.value", tab)
  const events = tab => browser.evaluate('window.events', tab)
  // Exercise the observer once more after either automation or a user action.
  const settle = tab => browser.evaluate(`new Promise(resolve => {
    document.querySelector('main').append(document.createElement('span'))
    setTimeout(resolve, 120)
  })`, tab)

  const filled = ['input:' + email, 'change:' + email]
  const waitForFill = tab => until(async () => (await fieldValue(tab)) === email, 'The address field did not receive the fixed email')

  await t.test('a fresh profile clicks Add email once and fills the fixed address without submitting', async () => {
    await browser.configure()
    await browser.show(interrupt + '?case=delayed', fixtureHTML(invitation, { delayed: true }))
    await waitForFill()
    await settle()
    assert.deepEqual(await events(), ['Add email', 'opened form', ...filled])
    // Once filled, the user's edits must keep control of the form.
    await browser.evaluate("document.querySelector('main input').value = ''")
    await settle()
    assert.equal(await fieldValue(), '')
  })

  const chineseForm = `<form><h1 data-testid="title">添加电子邮件地址</h1>
    <label for="email">电子邮箱</label><input id="email" type="email">
    <button type="submit" data-testid="primaryButton">下一步</button></form>`
  for (const [reason, saved, markup] of [
    ['a different saved address', previousEmail, addressForm()],
    ['an invalid saved address', 'no-at-sign', chineseForm],
    ['a missing saved address', undefined, addressForm()],
  ]) {
    await t.test('fills the fixed address and leaves Next to the user after an old opt-in with ' + reason, async () => {
      await browser.configure(saved, true)
      await browser.show(interrupt, fixtureHTML(markup))
      await waitForFill()
      await settle()
      assert.deepEqual(await events(), filled)
    })
  }

  const typed = 'typed-by-user@example.test'
  for (const [reason, url, initial, originalValue] of [
    ['different origin', 'https://other.example.test/interrupt/credentialaction', invitation, undefined],
    ['different Microsoft page', 'https://account.live.com/proofs/Add', invitation, undefined],
    ['similar interrupt path', interrupt + 'Other', invitation, undefined],
    ['different primary action', interrupt, invitation.replace('>Add email</button>', '>Continue</button>'), undefined],
    ['verification code', interrupt, challenge, ''],
    ['user-entered address', interrupt, addressForm(typed), typed],
  ]) {
    await t.test('leaves the ' + reason + ' untouched', async () => {
      await browser.configure()
      await browser.show(url, fixtureHTML(initial))
      await settle()
      assert.deepEqual(await events(), [])
      assert.equal(await fieldValue(), originalValue)
    })
  }

  const submitted = [...filled, 'Next', 'submitted address']
  const primary = "document.querySelector('main button[data-testid=\"primaryButton\"]')"
  const pending = addressForm('', nextButton('disabled'))
  const waitForSubmit = tab => until(async () => (await events(tab)).includes('submitted address'), 'Next was not submitted')
  async function showRecoveryPage(markup, setting = true) {
    await browser.configure(email, setting)
    await browser.show(interrupt, fixtureHTML(markup))
  }

  async function staysOnPage(tab, expectedURL) {
    await until(() => browser.evaluate('!document.hidden && document.hasFocus()', tab), 'The tested tab must be in the foreground')
    // Give the error view time to settle, as it would before an allowed return.
    await sleep(500)
    assert.equal(await browser.evaluate('location.href', tab), expectedURL)
  }
  const nextSelector = 'main button[data-testid="primaryButton"]'
  const errorURL = errorPageURL()

  await t.test('automatic Next returns the same tab once when a terminal error renders in the existing document', async () => {
    const tab = await browser.configure(email, true)
    await browser.show(interrupt, fixtureHTML(pending, { afterSubmit: terminalError + '<button>Try again</button>' }), tab)
    await waitForFill(tab)
    await browser.expectInbox(tab)
    await browser.evaluate(`document.addEventListener('submit', () => history.replaceState(null, '', ${JSON.stringify(errorURL)}), { once: true })
      ${primary}.disabled = false`, tab)
    await browser.waitForInbox(tab)

    await browser.show(errorURL, fixtureHTML(terminalError), tab)
    await staysOnPage(tab, errorURL)
  })

  await t.test('a trusted Next click can return after navigation to a new error document', async () => {
    const tab = await browser.configure()
    await browser.show(interrupt, fixtureHTML(addressForm()), tab)
    await waitForFill(tab)
    browser.serveDocument(errorURL, fixtureHTML('<p>Something went wrong.</p>'))
    await browser.expectInbox(tab)
    await browser.evaluate(`document.addEventListener('submit', () => {
      if (window.trustedClicks.includes('Next') && window.submittedValues[0] === ${JSON.stringify(email)}) {
        location.assign(${JSON.stringify(errorURL)})
      }
    }, { once: true })`, tab)
    await browser.click(nextSelector, tab)
    await browser.waitForInbox(tab)
  })

  await t.test('a popup opened by Next can return once while an unrelated tab on the same error page stays put', async () => {
    const source = await browser.configure()
    await browser.show(interrupt, fixtureHTML(addressForm()), source)
    await waitForFill(source)
    await browser.evaluate("document.addEventListener('submit', () => window.open('about:blank', '_blank', 'popup,width=520,height=400'), { once: true })", source)
    await browser.click(nextSelector, source)
    await waitForSubmit(source)
    const popup = await browser.attachPopup(source)
    await browser.activate(source)
    const unrelated = await browser.newPage()
    // Chromium can attach an opener tab ID to a new browser tab that has no DOM opener.
    const openerTabId = await browser.evaluate('chrome.tabs.update(' + unrelated.tabId + ', { openerTabId: ' +
      source.tabId + ' }).then(tab => tab.openerTabId)', browser.settingsTab)
    assert.equal(openerTabId, source.tabId)
    assert.equal(await browser.evaluate('window.opener === null', unrelated), true)
    await browser.show(errorURL, fixtureHTML(challenge), unrelated)
    await staysOnPage(unrelated, errorURL)
    await browser.show(errorURL, fixtureHTML(terminalError), unrelated)
    await staysOnPage(unrelated, errorURL)
    await browser.activate(popup)
    await browser.expectInbox(popup)
    await browser.show(errorURL, fixtureHTML(terminalError), popup)
    await browser.waitForInbox(popup)
    assert.equal(await browser.evaluate('location.href', source), interrupt)
    assert.deepEqual(await events(source), submitted)
    await browser.activate(source)
    await browser.show(errorURL, fixtureHTML(terminalError), source)
    await staysOnPage(source, errorURL)
  })

  for (const [reason, url, markup, verification = false] of [
    ['a matching URL with no error', errorURL, '<h1>Please wait</h1>'],
    ['a verification code prompt with an inline error', errorURL, challenge + '<p role="alert">Something went wrong.</p>', true],
    ['an error heading with a verification field', errorURL, terminalError + '<input autocomplete="one-time-code" value="fixture-code">', true],
    ['an error heading with an active identity confirmation', errorURL, terminalError + '<button>Verify your identity</button>', true],
    ['a lookalike OAuth return host', errorPageURL('https://login.live.com.example.test/oauth20_authorize.srf'), terminalError],
    ['a different OAuth return path', errorPageURL('https://login.live.com/oauth20_authorize.srf-other'), terminalError],
    ['an ambiguous OAuth continuation', errorURL + '&ru=' + encodeURIComponent(microsoftAuthorize), terminalError],
  ]) {
    await t.test('Next keeps ' + reason + ' in the current tab', async () => {
      const tab = await browser.configure(email, true)
      await browser.show(url, fixtureHTML(pending, { afterSubmit: markup }), tab)
      await waitForFill(tab)
      const codeReads = await browser.watchCodeReads(tab)
      await browser.evaluate(primary + '.disabled = false', tab)
      await waitForSubmit(tab)
      await staysOnPage(tab, url)
      if (verification) {
        // An error encountered during the verification step is distinct from the Add email submission.
        await browser.evaluate("document.querySelector('main').innerHTML = " + JSON.stringify(terminalError), tab)
        await staysOnPage(tab, url)
      }
      assert.equal(await codeReads(), 0)
      assert.deepEqual(await events(tab), submitted)
    })
  }

  await t.test('a terminal error title replaced by a code prompt during rendering leaves the prompt open', async () => {
    const tab = await browser.configure(email, true)
    await browser.show(errorURL, fixtureHTML(pending, { afterSubmit: terminalError }), tab)
    await waitForFill(tab)
    await browser.evaluate(`document.addEventListener('submit', () => {
      setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(challenge)} }, 40)
    }, { once: true })
    ${primary}.disabled = false`, tab)
    await waitForSubmit(tab)
    await staysOnPage(tab, errorURL)
    assert.equal(await browser.evaluate("document.querySelector('h1').innerText", tab), 'Enter code')
  })

  await t.test('a Back click on the filled address form cannot authorize a later error return', async () => {
    const tab = await browser.configure()
    await browser.show(errorURL, fixtureHTML(addressForm()), tab)
    await waitForFill(tab)
    await browser.click('button[type="button"]', tab)
    assert.deepEqual(await browser.evaluate('window.trustedClicks', tab), ['Back'])
    await browser.evaluate("document.querySelector('main').innerHTML = " + JSON.stringify(terminalError), tab)
    await staysOnPage(tab, errorURL)
    assert.deepEqual(await events(tab), [...filled, 'Back'])
  })

  await t.test('a toolbar handoff advances only its recovery tab once, including when the form appears later', async () => {
    const standalone = await browser.configure(undefined, undefined, email)
    await browser.openSettings()
    assert.equal(await browser.evaluate("document.querySelector('#auto-next').checked", browser.settingsTab), true)
    await browser.activate(standalone)
    await browser.show(interrupt, fixtureHTML(addressForm()), standalone)
    await waitForFill(standalone)
    const login = await browser.newPage()
    await browser.show(interrupt, fixtureHTML(invitation, { afterSubmit: challenge }), login, async () => {
      assert.equal(await browser.sendRecoveryNext(login), true)
    })
    await waitForSubmit(login)
    await settle(login)
    assert.deepEqual(await events(login), ['Add email', 'opened form', ...submitted])
    assert.deepEqual(await browser.evaluate('window.submittedValues', login), [email])
    assert.equal(await fieldValue(login), '', 'Verification should remain in the selected tab')
    await browser.show(interrupt, fixtureHTML(addressForm()), login)
    await settle(login)
    assert.deepEqual(await events(login), [], 'Reloading the completed step must keep the handoff consumed')
    await browser.activate(standalone)
    await settle(standalone)
    assert.deepEqual(await events(standalone), filled)
  })

  await t.test('requires the matching address and the installed worker as sender', async () => {
    const tab = await browser.configure()
    await browser.show(interrupt, fixtureHTML(addressForm()), tab)
    await waitForFill(tab)
    await browser.sendRecoveryNext(tab, previousEmail)
    await browser.sendRecoveryNext(tab, email, browser.settingsTab)
    await settle(tab)
    assert.deepEqual(await events(tab), filled)
    await browser.sendRecoveryNext(tab)
    await waitForSubmit(tab)
    assert.deepEqual(await events(tab), submitted)
  })

  await t.test('a profile that switched off Next keeps the toolbar recovery form for review', async () => {
    const tab = await browser.configure(email, false, email)
    await browser.openSettings()
    assert.equal(await browser.evaluate("document.querySelector('#auto-next').checked", browser.settingsTab), false)
    await browser.activate(tab)
    await browser.show(interrupt, fixtureHTML(addressForm()), tab)
    await browser.sendRecoveryNext(tab)
    await waitForFill(tab)
    await settle(tab)
    assert.deepEqual(await events(tab), filled)
  })

  await t.test('opt-in clicks Next after input and change once per recovery flow', async () => {
    const url = interrupt + '?case=opt-in'
    const tab = await browser.configure(email, true)
    await browser.show(url, fixtureHTML(invitation, { delayed: true, afterSubmit: challenge }), tab)
    await waitForSubmit(tab)
    await settle(tab)
    assert.deepEqual(await events(tab), ['Add email', 'opened form', ...submitted])
    assert.deepEqual(await browser.evaluate('window.submittedValues', tab), [email])
    assert.equal(await fieldValue(tab), '', 'The verification field should be left for the user')

    await browser.evaluate("document.querySelector('main').innerHTML = " + JSON.stringify(addressForm()), tab)
    await settle(tab)
    assert.deepEqual(await events(tab), ['Add email', 'opened form', ...submitted])
    assert.equal(await fieldValue(tab), '', 'A rerender after submission must stay untouched')

    await browser.show(url, fixtureHTML(addressForm()), tab)
    await settle(tab)
    assert.deepEqual(await events(tab), [], 'A new document at the same step must not repeat the submission')
    assert.equal(await fieldValue(tab), '')

    const newTab = await browser.newPage()
    await browser.show(url, fixtureHTML(addressForm()), newTab)
    await waitForSubmit(newTab)
    await settle(newTab)
    assert.deepEqual(await events(newTab), submitted)
    assert.deepEqual(await browser.evaluate('window.submittedValues', newTab), [email])
  })

  for (const [name, initial, mutation] of [
    ['enables the disabled Next', pending, primary + '.disabled = false'],
    ['replaces an aria-disabled Next', addressForm('', nextButton('aria-disabled="true"')),
      primary + '.outerHTML = ' + JSON.stringify(nextButton('hidden') + nextButton())],
  ]) {
    await t.test('submits once when the original address form ' + name, async () => {
      await showRecoveryPage(initial)
      await waitForFill()
      await settle()
      assert.deepEqual(await events(), filled)
      await browser.evaluate(mutation)
      await waitForSubmit()
      await settle()
      assert.deepEqual(await events(), submitted)
      assert.deepEqual(await browser.evaluate('window.submittedValues'), [email])
    })
  }

  for (const [name, buttons, outside = ''] of [
    ['two visible Next buttons', nextButton() + nextButton()],
    ['a second Next button associated from outside the form', nextButton(), nextButton('form="recovery-form"')],
    ['a hidden Next button', nextButton('style="visibility:hidden"')],
    ['a Next button owned by another form', nextButton('form="different"')],
    ['a cross-origin submission target', nextButton('formaction="https://other.example.test/submit"')],
    ['a submission targeting a new tab', nextButton('formtarget="_blank"')],
    ['a non-submit Next button', '<button type="button" data-testid="primaryButton">Next</button>'],
    ['a Next button without the official marker', '<button type="submit">Next</button>'],
    ['a different primary action', '<button type="submit" data-testid="primaryButton">Verify</button>'],
  ]) {
    await t.test('does not auto-submit with ' + name, async () => {
      await showRecoveryPage(addressForm('', buttons) + outside + '<form id="different"></form>')
      await waitForFill()
      await settle()
      assert.deepEqual(await events(), filled)
    })
  }

  for (const value of [false, 'true']) {
    await t.test('requires the Boolean opt-in for setting ' + JSON.stringify(value), async () => {
      await showRecoveryPage(addressForm(), value)
      await waitForFill()
      await settle()
      assert.deepEqual(await events(), filled)
    })
  }

  const errorMessage = '<p role="alert">Please use a different email address.</p>'
  for (const [name, initial, value] of [
    ['a user-entered address', addressForm(typed), typed],
    ['an existing address identical to the fixed one', addressForm(email), email],
    ['an address form already showing an error', addressForm('', errorMessage + nextButton()), ''],
    ['a verification-code screen', challenge, ''],
  ]) {
    await t.test('leaves ' + name + ' untouched even after opt-in', async () => {
      await showRecoveryPage(initial)
      await settle()
      assert.deepEqual(await events(), [])
      assert.equal(await fieldValue(), value)
    })
  }

  await t.test('yields to edits even when the user restores the fixed address', async () => {
    await showRecoveryPage(pending)
    await waitForFill()
    for (const text of [typed, email]) {
      await browser.evaluate("document.querySelector('main input').focus(); document.querySelector('main input').select()")
      await browser.input('insertText', { text })
      assert.equal(await fieldValue(), text)
    }
    await browser.evaluate(primary + '.disabled = false')
    await settle()
    assert.deepEqual(await events(), [...filled, 'input:' + typed, 'input:' + email])
  })

  await t.test('does not send again after a trusted click on Next', async () => {
    await showRecoveryPage(addressForm('', nextButton('aria-disabled="true"')))
    await waitForFill()
    await browser.click('main button[data-testid="primaryButton"]')
    await waitForSubmit()
    await browser.evaluate(primary + ".removeAttribute('aria-disabled')")
    await settle()
    assert.deepEqual(await browser.evaluate('window.trustedClicks'), ['Next'])
    assert.deepEqual(await events(), submitted)
  })

  await t.test('does not send again after the user submits by keyboard', async () => {
    await showRecoveryPage(pending)
    await waitForFill()
    await browser.evaluate(`(() => {
      const field = document.querySelector('main input')
      field.focus()
      field.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.isTrusted) {
          event.preventDefault()
          field.form.requestSubmit()
        }
      })
    })()`)
    for (const type of ['keyDown', 'keyUp']) {
      await browser.input('dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    }
    await waitForSubmit()
    await browser.evaluate(primary + '.disabled = false')
    await settle()
    assert.deepEqual(await events(), [...filled, 'submitted address'])
  })

  await t.test('stops when validation fails while Next is pending', async () => {
    await showRecoveryPage(pending)
    await waitForFill()
    await browser.evaluate(`${primary}.insertAdjacentHTML('beforebegin', ${JSON.stringify(errorMessage)})`)
    await settle()
    await browser.evaluate("document.querySelector('[role=alert]').remove(); " + primary + '.disabled = false')
    await settle()
    assert.deepEqual(await events(), filled)
  })

  await t.test('abandons a pending Next when the address-entry screen is replaced', async () => {
    await showRecoveryPage(pending)
    await waitForFill()
    for (const markup of [challenge, addressForm()]) {
      await browser.evaluate("document.querySelector('main').innerHTML = " + JSON.stringify(markup))
      await settle()
      assert.equal(await fieldValue(), '')
      assert.deepEqual(await events(), filled)
    }
  })

  const reuseFieldForCode = `
    const field = document.querySelector('main input')
    field.form.querySelector('h1').textContent = 'Enter code'
    field.labels[0].textContent = 'Verification code'
    field.autocomplete = 'one-time-code'
    field.value = 'fixture-code'
    ${primary}.disabled = false`
  for (const notify of [false, true]) {
    await t.test('never reads the address field reused for a code' + (notify ? ' during a framework input event' : ''), async () => {
      await showRecoveryPage(pending)
      await waitForFill()
      const codeReads = await browser.watchCodeReads()
      await browser.evaluate(`(() => {
        ${reuseFieldForCode}
        ${notify ? "field.dispatchEvent(new Event('input', { bubbles: true }))" : ''}
      })()`)
      await settle()
      assert.equal(await codeReads(), 0)
      assert.equal(await fieldValue(), 'fixture-code')
      assert.deepEqual(await events(), notify ? [...filled, 'input:fixture-code'] : filled)
    })
  }
  await t.test('stops before change when the address input handler opens verification', async () => {
    await showRecoveryPage('')
    const codeReads = await browser.watchCodeReads()
    await browser.evaluate(`
      document.addEventListener('input', () => { ${reuseFieldForCode} }, { once: true })
      document.querySelector('main').innerHTML = ${JSON.stringify(addressForm())}`)
    await until(async () => (await fieldValue()) === 'fixture-code', 'The fixture should advance on input')
    await settle()
    assert.equal(await codeReads(), 0)
    assert.deepEqual(await events(), ['input:' + email])
  })

  await t.test('abandons a pending Next when the tab navigates to a different step', async () => {
    await showRecoveryPage(pending)
    await waitForFill()
    await browser.evaluate("history.pushState(null, '', '/proofs/verify'); " + primary + '.disabled = false')
    await settle()
    assert.deepEqual(await events(), filled)
    await browser.evaluate("history.replaceState(null, '', '/interrupt/credentialaction')")
    await settle()
    assert.deepEqual(await events(), filled)
  })

  const inOptions = expression => browser.evaluate(expression, browser.settingsTab)
  const waitForSavedNext = enabled => until(async () => {
    const settings = await inOptions("chrome.storage.local.get(['recoveryEmail', 'autoClickRecoveryNext'])")
    return settings.recoveryEmail === email && settings.autoClickRecoveryNext === enabled
  }, 'Options did not save the Next preference for the fixed address')

  await t.test('enabling from options sends only after returning to the foreground recovery tab', async () => {
    const first = await browser.configure(previousEmail, true)
    await browser.show(interrupt + '?case=first', fixtureHTML(addressForm()), first)
    await waitForFill(first)
    const second = await browser.newPage()
    await browser.show(interrupt + '?case=second', fixtureHTML(addressForm()), second)
    await waitForFill(second)
    await browser.openSettings()
    for (const tab of [first, second]) {
      await until(() => browser.evaluate('document.hidden', tab), 'Recovery tab should be in the background')
    }
    assert.equal(await inOptions("document.querySelector('#email').value"), email)
    assert.equal(await inOptions("document.querySelector('#email').readOnly"), true)
    assert.equal(await inOptions("document.querySelector('#auto-next').checked"), false)
    // Observe the copy action without changing the user's system clipboard.
    await inOptions('navigator.clipboard.writeText = async value => { window.copiedEmail = value }')
    await browser.click('#copy', browser.settingsTab)
    assert.equal(await inOptions('window.copiedEmail'), email)
    await browser.click('#auto-next', browser.settingsTab)
    await browser.click('#save', browser.settingsTab)
    await waitForSavedNext(true)
    for (const tab of [first, second]) {
      await settle(tab)
      assert.deepEqual(await events(tab), filled)
    }
    await browser.openSettings()
    assert.equal(await inOptions("document.querySelector('#auto-next').checked"), true)
    await browser.activate(second)
    await waitForSubmit(second)
    await settle(first)
    assert.deepEqual(await events(first), filled)
    assert.deepEqual(await events(second), submitted)
  })

  await t.test('preconfigured opt-in waits for a background address tab to be selected', async () => {
    const tab = await browser.configure(email, true)
    await browser.show(interrupt, fixtureHTML(pending), tab)
    await waitForFill(tab)
    await settle(tab)
    await browser.newPage()
    await until(() => browser.evaluate('document.hidden', tab), 'Recovery tab should be in the background')
    await browser.evaluate(primary + '.disabled = false', tab)
    await settle(tab)
    assert.deepEqual(await events(tab), filled)
    await browser.activate(tab)
    await waitForSubmit(tab)
    assert.deepEqual(await events(tab), submitted)
  })

  await t.test('switching off Next in options keeps fixed autofill enabled', async () => {
    await browser.configure(email, true)
    await browser.openSettings()
    assert.equal(await inOptions("document.querySelector('#auto-next').checked"), true)
    await browser.click('#auto-next', browser.settingsTab)
    await browser.click('#save', browser.settingsTab)
    await waitForSavedNext(false)
    const tab = await browser.newPage()
    await browser.show(interrupt, fixtureHTML(addressForm()), tab)
    await waitForFill(tab)
    await settle(tab)
    assert.deepEqual(await events(tab), filled)
  })

  for (const [name, settings] of [
    ['disabling the option', { autoClickRecoveryNext: false }],
    ['changing the saved address', { recoveryEmail: typed }],
  ]) {
    await t.test(name + ' prevents a pending Next', async () => {
      await showRecoveryPage(pending)
      await waitForFill()
      await browser.saveSettings(settings)
      await settle()
      await browser.evaluate(primary + '.disabled = false')
      await settle()
      assert.deepEqual(await events(), filled)
      assert.equal(await fieldValue(), email)
    })
  }
  assert.deepEqual(browser.unexpected, [], 'The extension must not trigger extra network requests or navigation')
})
