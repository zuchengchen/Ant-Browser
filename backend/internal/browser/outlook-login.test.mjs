import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const assets = new URL('./builtinassets/outlook-login/', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))
const { stageOutlookLogin, waitForOutlookLoginWorker } = await import(new URL('login.js', assets))
const { outlookSignInPage } = await import(new URL('sign-in-page.js', assets))
const extensionOrigin = 'chrome-extension://mecapnmjhdjjejihnodlphneknhhenka'
const handoff = extensionOrigin + '/handoff.html'
const toolbarMailURL = 'https://outlook.live.com/mail/?prompt=select_account'
const outlookMail = 'https://outlook.live.com/mail/'
const microsoftLogin = 'https://login.microsoftonline.com/common/login'
const microsoftAuthorize = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?redirect_uri=' +
  encodeURIComponent(outlookMail)
const consumerAuthorize = 'https://login.live.com/oauth20_authorize.srf?redirect_uri=' +
  encodeURIComponent(outlookMail)
const email = 'mailbox@outlook.example.test'
const password = 'synthetic ---- password '
const emailCodeURL = 'http://acg-mail-tool.example.test/detail?email=mailbox@outlook.example.test'
const recoveryEmail = 'binginingbot3@gmail.com'
const recoveryPrompt = 'https://account.live.com/interrupt/credentialaction'
const openedTab = 27
const windowId = 23
const activeRect = { width: 160, height: 26, top: 10, bottom: 36, left: 10, right: 170 }
const belowFoldButton = {
  viewportHeight: 339,
  buttonRect: { ...activeRect, top: 350, bottom: 376 },
}
let workerLoads = 0

function element(overrides = {}) {
  return {
    isConnected: true,
    parentElement: null,
    textContent: '',
    style: { visibility: 'visible', display: 'block', opacity: '1' },
    getBoundingClientRect: () => activeRect,
    getAttribute: () => null,
    closest: () => null,
    matches: () => false,
    ...overrides,
  }
}

class FixtureInput {
  #value = ''

  constructor(props) {
    Object.assign(this, element(), props)
    this.events = []
  }

  get value() { return this.#value }
  set value(value) { this.#value = value }
  dispatchEvent(event) { this.events.push(event.type) }
}

function signInDocument(kind, options = {}) {
  const location = new URL(options.url ?? microsoftAuthorize)
  const consumer = location.origin === 'https://login.live.com'
  const modern = consumer && options.modernConsumer === true
  const formTestId = options.formTestId ?? (modern ? 'passwordEntryForm' : 'passwordForm')
  const formSelector = modern ? `form[data-testid="${formTestId}"]` : `form#i0281[data-testid="${formTestId}"]`
  const submitSelector = modern ? 'button[data-testid="primaryButton"][type="submit"]' : '#idSIButton9[type="submit"]'
  const form = {
    method: options.formMethod ?? 'post',
    target: options.formTarget ?? '',
    action: options.formAction ?? (consumer ? 'https://login.live.com/ppsecure/post.srf' : microsoftLogin),
    matches: selector => consumer && kind === 'password' && selector === formSelector,
    querySelector: selector => selector === 'input[type="hidden"][name="loginfmt"]' && options.formEmail
      ? { value: options.formEmail } : null,
    querySelectorAll: selector => selector === submitSelector ? [button] : [],
  }
  const username = new FixtureInput({ id: 'i0116', form })
  const pwd = kind === 'email' || kind === 'password'
    ? new FixtureInput({ id: modern ? 'passwordEntry' : 'i0118', form })
    : null
  const legacyPassword = modern
    ? (options.ambiguousPassword ? new FixtureInput({ id: 'i0118', form }) : null)
    : pwd
  const modernPasswords = modern && pwd ? [pwd] : []
  if (modernPasswords.length && options.duplicateModernPassword) {
    modernPasswords.push(new FixtureInput({ id: 'passwordEntry', form }))
  }
  const passwords = [...modernPasswords, ...(legacyPassword ? [legacyPassword] : [])]
  if (kind === 'email') {
    // The Microsoft email document can also have a password decoy.
    Object.assign(pwd, {
      closest: () => ({}),
      style: { visibility: 'visible', display: 'block', opacity: '0' },
      getBoundingClientRect: () => ({ ...activeRect, left: -1000, right: -840 }),
    })
  }
  const identity = kind === 'password' ? element({ textContent: options.identity ?? email }) : null
  const error = kind === 'error' ? element({ textContent: 'Incorrect synthetic password' }) : null
  const verification = kind === 'verify' || options.verification ? element() : null
  const submitted = []
  const button = element({
    form,
    style: { visibility: options.buttonVisibility ?? 'visible', display: 'block', opacity: '1' },
    getBoundingClientRect: () => options.buttonRect ?? activeRect,
    getAttribute: name => name === 'formtarget' ? options.submitTarget ?? null : null,
    hasAttribute: () => false,
    click() {
      const input = kind === 'email' ? username : pwd
      submitted.push({ kind, value: input.value, events: input.events.slice() })
    },
  })
  const fixtureNodes = new Map([
    ['input#i0116[name="loginfmt"][type="email"]', kind === 'email' ? [username] : []],
    ['input#usernameEntry[type="email"][autocomplete~="username"]', []],
    ['input#i0118[name="passwd"][type="password"]', legacyPassword ? [legacyPassword] : []],
    ['input#passwordEntry[name="passwd"][type="password"]', modernPasswords],
    ['input[type="password"]', passwords],
    ['#displayName', !consumer && identity ? [identity] : []],
    ['[data-testid="identityBanner"] #userDisplayName', consumer && !modern && identity ? [identity] : []],
    ['[data-testid="identityBanner"] #bannerText', modern && identity ? [identity] : []],
    ['#idSIButton9[type="submit"]', modern ? [] : [button]],
    ['button[data-testid="primaryButton"][type="submit"]', modern ? [button] : []],
  ])
  function select(selector) {
    if (selector === '#usernameError, #passwordError, #i0116Error, #i0118Error') return error ? [error] : []
    if (selector.includes('#iProofEmail')) return verification ? [verification] : []
    const selectors = selector.split(',').map(part => part.trim())
    for (const part of selectors) assert.ok(fixtureNodes.has(part), 'Unexpected fixture selector ' + part)
    return [...new Set(selectors.flatMap(part => fixtureNodes.get(part)))]
  }
  const document = {
    querySelector(selector) {
      if (selector === 'base[target]') {
        return options.baseTarget === undefined ? null : element({ getAttribute: () => options.baseTarget })
      }
      return select(selector)[0] ?? null
    },
    querySelectorAll: select,
  }
  const window = { innerWidth: 800, innerHeight: options.viewportHeight ?? 600 }
  window.top = options.frame ? {} : window
  return {
    url: location.href,
    submitted,
    get passwordWasWritten() {
      return passwords.some(field => field.value !== '' || field.events.length > 0)
    },
    run(func, args) {
      return runInNewContext(`(${func})(...args)`, {
        args, window, location, document, URL, Event, HTMLInputElement: FixtureInput,
        getComputedStyle: node => node.style,
      })
    },
  }
}

async function chromiumFixture(t, pages = [], { replaceDocument = false } = {}) {
  let index = 0
  let click
  let receive
  let install
  let skippedWaiting = 0
  let resolveStatus
  const opened = []
  const injections = []
  const tabMessages = []
  const session = {}
  const status = new Promise(resolve => { resolveStatus = resolve })
  const sender = { id: extensionOrigin.slice('chrome-extension://'.length), url: handoff, frameId: 0, tab: { windowId } }
  const report = {}
  const api = {
    action: {
      onClicked: { addListener(handler) { click = handler } },
      async setTitle({ tabId, title }) {
        assert.equal(tabId, openedTab)
        report.title = title
      },
      async setBadgeText({ tabId, text }) {
        assert.equal(tabId, openedTab)
        resolveStatus({ ...report, text })
      },
    },
    runtime: {
      id: sender.id,
      getURL: path => extensionOrigin + '/' + path,
      onMessage: { addListener(handler) { receive = handler } },
      sendMessage(message) { return send(message, sender) },
    },
    storage: {
      session: {
        async get(keys) {
          const values = {}
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            if (Object.hasOwn(session, key)) values[key] = session[key]
          }
          return values
        },
        async set(values) { Object.assign(session, values) },
      },
    },
    tabs: {
      async create(details) {
        opened.push(details)
        return { id: openedTab }
      },
      async get(id) {
        assert.equal(id, openedTab)
        const page = pages[index]
        assert.ok(page, 'Ran beyond the last fixture document')
        const tab = { id, status: 'complete' }
        if (page.url !== undefined) tab.url = page.url
        return tab
      },
      async sendMessage(tabId, message, options) {
        tabMessages.push({ tabId, message, options })
        if (!pages[index]?.hasRecoveryScript) throw new Error('No content script in this document')
        return true
      },
    },
    scripting: {
      async executeScript({ target, func, args }) {
        assert.equal(target.tabId, openedTab)
        const documentId = 'document-' + index
        const page = pages[index]
        assert.ok(page.run, 'Injected into a non-login document')
        injections.push({ target, args })
        if (target.documentIds) {
          assert.deepEqual(target.documentIds, [documentId])
          if (replaceDocument && args[0] === 'password') throw new Error('Document navigated')
        } else {
          assert.deepEqual(target.frameIds, [0])
          assert.equal(args.length, 2, 'A probe cannot carry a password')
        }
        const result = page.run(func, args)
        if (result === 'submitted') index++
        return [{ frameId: 0, documentId, result }]
      },
    },
  }
  const previous = { chrome: globalThis.chrome, location: globalThis.location, window: globalThis.window, self: globalThis.self }
  globalThis.chrome = api
  globalThis.location = new URL(handoff)
  globalThis.window = {}
  globalThis.window.top = globalThis.window
  globalThis.self = {
    addEventListener(type, listener) {
      assert.equal(type, 'install')
      install = listener
    },
    async skipWaiting() { skippedWaiting++ },
  }
  t.after(() => Object.assign(globalThis, previous))

  function send(message, source) {
    return new Promise(resolve => {
      if (!receive(message, source, resolve)) resolve(undefined)
    })
  }
  async function loadWorker() {
    const script = new URL(manifest.background.service_worker, assets)
    script.searchParams.set('worker', ++workerLoads)
    await import(script)
  }
  await loadWorker()
  async function installWorker() {
    let activation
    install({ waitUntil(promise) { activation = promise } })
    assert.ok(activation instanceof Promise)
    await activation
    return skippedWaiting
  }
  return {
    click: details => click(details), opened, injections, tabMessages, status,
    session, send, sender, loadWorker, installWorker,
  }
}

test('the Outlook action opens the account selector in the clicked window without valid staged credentials', async t => {
  const browser = await chromiumFixture(t)
  browser.session.outlookRecoveryNextEmail = recoveryEmail
  await browser.click({ windowId })
  browser.session.antOutlookLogin = { email, password: ' ' }
  await browser.click({ windowId: windowId + 1 })
  assert.deepEqual(browser.opened, [
    { windowId, url: toolbarMailURL, active: false },
    { windowId: windowId + 1, url: toolbarMailURL, active: false },
  ])
  assert.deepEqual(browser.injections, [])
  assert.deepEqual(browser.tabMessages, [])
})

test('an installed worker activates when an unpacked extension is upgraded', async t => {
  const browser = await chromiumFixture(t)
  assert.equal(await browser.installWorker(), 1)
})

test('the readiness message only acknowledges the verified handoff sender', async t => {
  const browser = await chromiumFixture(t)
  const message = { type: 'outlook-login-ready' }
  assert.equal(await browser.send(message, { ...browser.sender, id: 'another-extension' }), undefined)
  assert.equal(await browser.send(message, { ...browser.sender, url: outlookMail }), undefined)
  assert.equal(await browser.send(message, { ...browser.sender, frameId: 1 }), undefined)
  assert.equal(await browser.send(message, { ...browser.sender, tab: undefined }), undefined)
  assert.equal(await waitForOutlookLoginWorker(), true)
  globalThis.location = new URL(outlookMail)
  assert.equal(await waitForOutlookLoginWorker(), false)
  assert.deepEqual(browser.opened, [])
  assert.deepEqual(browser.session, {})
})

async function recoveryReturnFixture(t) {
  const browser = await chromiumFixture(t)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let pending = Promise.resolve()
  const locks = { request(name, callback) {
    assert.equal(name, 'outlookRecoverySubmissions')
    const result = pending.then(callback)
    pending = result.catch(() => {})
    return result
  } }
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete globalThis.navigator
  })
  const source = {
    ...browser.sender, origin: 'https://account.live.com', url: recoveryPrompt + '?case=submit',
    documentLifecycle: 'active', documentId: 'source-document', tab: { id: openedTab, windowId },
  }
  const popup = {
    ...source, documentId: 'popup-document', tab: { id: openedTab + 1, openerTabId: openedTab, windowId: windowId + 1 },
  }
  return {
    browser, source, popup,
    submitted: sender => browser.send({ type: 'outlook-recovery-submitted' }, sender),
    take: (sender, hasOpener) => browser.send({ type: 'outlook-recovery-error-return', hasOpener }, sender),
  }
}

test('a Next submission survives worker sleep and is consumed once by its tab or the popup it opened', async t => {
  const { browser, source, popup, submitted, take } = await recoveryReturnFixture(t)
  assert.equal(await take(source), false)
  assert.equal(await submitted(source), true)
  await browser.loadWorker()
  assert.equal(await take(popup, true), true)
  assert.equal(await take(source), false)
  assert.equal(await submitted(source), false, 'A repeated notification from the consumed document cannot rearm it')
  assert.equal(await take(popup, true), false)

  const nextDocument = { ...source, documentId: 'second-login-document' }
  assert.equal(await submitted(nextDocument), true)
  const results = await Promise.all([take(nextDocument), take(popup, true), take(nextDocument)])
  assert.deepEqual(results, [true, false, false])
  assert.deepEqual(browser.opened, [])
  assert.deepEqual(browser.tabMessages, [])
})

test('only the trusted top-level recovery document can report Next or take the matching return', async t => {
  const { browser, source, submitted, take } = await recoveryReturnFixture(t)
  const invalid = [
    { id: 'different-extension' }, { origin: 'null' }, { url: 'https://example.test/interrupt/credentialaction' },
    { url: recoveryPrompt + 'Other' }, { frameId: 1 }, { documentLifecycle: 'prerender' },
    { documentId: '' }, { tab: undefined }, { tab: { id: -1, windowId } },
  ].map(override => ({ ...source, ...override }))
  for (const sender of invalid) assert.equal(await submitted(sender), false)
  assert.deepEqual(browser.session, {})
  assert.equal(await submitted(source), true)
  for (const sender of invalid) assert.equal(await take(sender), false)
  const unrelated = { ...source, documentId: 'unrelated-document', tab: { id: openedTab + 2, windowId } }
  assert.equal(await browser.send({
    type: 'outlook-recovery-error-return', hasOpener: true, tabId: openedTab, openerTabId: openedTab,
  }, unrelated), false)
  assert.equal(await take(source), true)
})

test('an independent tab with a browser openerTabId cannot take or cancel the source return', async t => {
  const { browser, source, popup, submitted, take } = await recoveryReturnFixture(t)
  assert.equal(await submitted(source), true)
  for (const type of ['outlook-recovery-error-return', 'outlook-recovery-verification']) {
    for (const payload of [{ type }, { type, hasOpener: false }, { type, hasOpener: 'true' }]) {
      assert.equal(await browser.send(payload, popup), false)
    }
  }
  assert.equal(await take(source, false), true)
})

test('recovery return expires after 75 seconds and leaves concurrent attempts independent', async t => {
  const { browser, source, popup, submitted, take } = await recoveryReturnFixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const other = { ...source, tab: { id: openedTab + 2, windowId }, documentId: 'other-login' }
  await submitted(source)
  now += 30_000
  await submitted(other)
  now += 45_000
  assert.equal(await take(popup, true), false)
  assert.equal(await take(other), true)
  assert.deepEqual(Object.keys(browser.session.outlookRecoverySubmissions), [String(other.tab.id)])
})

test('a subsequent security challenge ends the source tab’s return and can never authorize navigation', async t => {
  const { browser, source, popup, submitted, take } = await recoveryReturnFixture(t)
  const verification = { type: 'outlook-recovery-verification', hasOpener: true }
  const unrelated = { ...source, tab: { id: openedTab + 2, windowId } }
  await submitted(source)
  assert.equal(await browser.send(verification, unrelated), false)
  assert.equal(await browser.send(verification, { ...popup, id: 'another-extension' }), false)
  assert.equal(await submitted(source), true, 'The unrelated reports must leave the source submission open')
  assert.equal(await browser.send(verification, popup), false)
  assert.equal(await take(source), false)
  assert.equal(await take(popup, true), false)
  assert.equal(await submitted(source), false)
})

test('a broken session store cannot authorize an error-page return', async t => {
  const { source, submitted, take } = await recoveryReturnFixture(t)
  assert.equal(await submitted(source), true)
  const blocked = t.mock.method(globalThis.chrome.storage.session, 'set', async () => { throw new Error('write failed') })
  assert.equal(await take(source), false)
  blocked.mock.restore()
  assert.equal(await take(source), true)
})

test('a stalled readiness message can retry without handing off credentials', { timeout: 5000 }, async t => {
  const browser = await chromiumFixture(t)
  const messages = []
  globalThis.chrome.runtime.sendMessage = message => {
    messages.push(message)
    if (messages.length === 1) return new Promise(() => {})
    return browser.send(message, browser.sender)
  }
  assert.equal(await waitForOutlookLoginWorker(), true)
  assert.deepEqual(messages, [{ type: 'outlook-login-ready' }, { type: 'outlook-login-ready' }])
  assert.deepEqual(browser.opened, [])
})

test('a worker that never responds stays unavailable after bounded probes', { timeout: 5000 }, async t => {
  const browser = await chromiumFixture(t)
  let attempts = 0
  globalThis.chrome.runtime.sendMessage = () => {
    attempts++
    return new Promise(() => {})
  }
  assert.equal(await waitForOutlookLoginWorker(), false)
  assert.equal(attempts, 3)
  assert.deepEqual(browser.opened, [])
  assert.deepEqual(browser.session, {})
})

test('a staged account waits for a toolbar click and deduplicates concurrent clicks', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password', { url: microsoftLogin, formEmail: email })
  const browser = await chromiumFixture(t, [usernamePage, passwordPage, { url: outlookMail }])
  assert.equal(await stageOutlookLogin('  ' + email + '  ', password), true)
  assert.deepEqual(browser.opened, [])
  assert.deepEqual(browser.injections, [])
  assert.deepEqual(browser.session, { antOutlookLogin: { email, password }, outlookRecoveryNextEmail: '' })
  await browser.loadWorker()
  await Promise.all([browser.click({ windowId }), browser.click({ windowId }), browser.click({ windowId: windowId + 1 })])
  assert.deepEqual(await browser.status, { title: '请在 Outlook 页面确认登录账号', text: '' })
  assert.deepEqual(browser.opened, [{ windowId, url: toolbarMailURL, active: false }])
  assert.deepEqual(usernamePage.submitted, [{ kind: 'email', value: email, events: ['input', 'change'] }])
  assert.deepEqual(passwordPage.submitted, [{ kind: 'password', value: password, events: ['input', 'change'] }])
  assert.deepEqual(browser.injections.filter(job => job.args.includes(password)).map(job => job.target),
    [{ tabId: openedTab, documentIds: ['document-1'] }])
  assert.deepEqual(browser.session, { antOutlookLogin: { email, password }, outlookRecoveryNextEmail: '' })
})

test('a staged mailbox also opens the inbox code page in the same window', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password', { url: microsoftLogin, formEmail: email })
  const browser = await chromiumFixture(t, [usernamePage, passwordPage, { url: outlookMail }])
  assert.equal(await stageOutlookLogin(email, password, '', emailCodeURL), true)
  assert.deepEqual(browser.session, {
    antOutlookLogin: { email, password, emailCodeURL }, outlookRecoveryNextEmail: '',
  })
  await browser.click({ windowId })
  assert.deepEqual(browser.opened, [
    { windowId, url: toolbarMailURL, active: false },
    { windowId, url: emailCodeURL, active: false },
  ])
  assert.deepEqual(passwordPage.submitted, [{ kind: 'password', value: password, events: ['input', 'change'] }])
})

test('a consumer account password form is also supported after the email step', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password', { url: 'https://login.live.com/login.srf', formEmail: email })
  const browser = await chromiumFixture(t, [usernamePage, passwordPage, { url: outlookMail }])
  assert.equal(await stageOutlookLogin(email, password), true)
  await browser.click({ windowId })
  assert.equal((await browser.status).text, '')
  assert.deepEqual(passwordPage.submitted, [{ kind: 'password', value: password, events: ['input', 'change'] }])
})

test('modern consumer authorization submits the bound password once with the button below the viewport', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password', {
    url: consumerAuthorize + '&login_hint=' + encodeURIComponent(email),
    modernConsumer: true,
    formTarget: '_top',
    ...belowFoldButton,
  })
  assert.equal(passwordPage.run(outlookSignInPage, ['password', email]), 'password')
  assert.equal(passwordPage.passwordWasWritten, false)
  const browser = await chromiumFixture(t, [usernamePage, passwordPage, { url: outlookMail }])
  assert.equal(await stageOutlookLogin(email, password), true)
  await browser.click({ windowId })
  assert.deepEqual(await browser.status, { title: '请在 Outlook 页面确认登录账号', text: '' })
  assert.deepEqual(usernamePage.submitted, [{ kind: 'email', value: email, events: ['input', 'change'] }])
  assert.deepEqual(passwordPage.submitted, [{ kind: 'password', value: password, events: ['input', 'change'] }])
  assert.deepEqual(browser.injections.filter(job => job.args.includes(password)).map(job => job.target),
    [{ tabId: openedTab, documentIds: ['document-1'] }])
})

test('consumer authorization blocks unverified password forms before writing the password', () => {
  const defaultURL = consumerAuthorize + '&login_hint=' + encodeURIComponent(email)
  const blocked = [
    ['different visible account despite the matching URL hint', { identity: 'other@example.test' }],
    ['visible legacy and modern password inputs', { ambiguousPassword: true }],
    ['duplicate visible modern password inputs', { duplicateModernPassword: true }],
    ['unrecognized password form', { formTestId: 'otherForm' }],
    ['submit to another origin', { formAction: 'https://example.test/ppsecure/post.srf' }],
    ['submit to another path', { formAction: 'https://login.live.com/elsewhere' }],
    ['non-POST form', { formMethod: 'get' }],
    ['submit to another tab', { submitTarget: '_blank' }],
    ['CSS-hidden button below the viewport', { ...belowFoldButton, buttonVisibility: 'hidden' }],
    ['legacy form with its submit below the viewport', { ...belowFoldButton, modernConsumer: false }],
    ['visible security prompt', { verification: true }],
    ['non-Outlook OAuth redirect', { url: consumerAuthorize.replace(encodeURIComponent(outlookMail), 'https://example.test') }],
    ['missing OAuth redirect', { url: defaultURL.replace(/redirect_uri=[^&]+&/, '') }],
    ['ambiguous OAuth redirect', { url: defaultURL + '&redirect_uri=' + encodeURIComponent(outlookMail) }],
  ]
  for (const [reason, options] of blocked) {
    const doc = signInDocument('password', {
      url: defaultURL, modernConsumer: true, formTarget: '_top', ...options,
    })
    assert.notEqual(doc.run(outlookSignInPage, ['password', email]), 'password', reason)
    const action = doc.run(outlookSignInPage, ['password', email, password])
    assert.ok(['continue', 'waiting', 'rejected'].includes(action), reason)
    assert.equal(doc.passwordWasWritten, false, reason)
    assert.deepEqual(doc.submitted, [], reason)
  }
})

test('a different account at the password step keeps the page and gets no password', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password', { identity: 'other@example.test' })
  const browser = await chromiumFixture(t, [usernamePage, passwordPage])
  assert.equal(await stageOutlookLogin(email, password, recoveryEmail), true)
  await browser.click({ windowId })
  assert.deepEqual(await browser.status, { title: '请在当前页面继续 Outlook 登录', text: '!' })
  assert.equal(usernamePage.submitted.length, 1)
  assert.deepEqual(passwordPage.submitted, [])
  assert.deepEqual(browser.tabMessages, [])
  assert.ok(browser.injections.every(job => !job.args.includes(password)))
})

test('a password document replaced after probing is never retried', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password')
  const browser = await chromiumFixture(t, [usernamePage, passwordPage], { replaceDocument: true })
  assert.equal(await stageOutlookLogin(email, password, recoveryEmail), true)
  await browser.click({ windowId })
  assert.equal((await browser.status).text, '!')
  assert.equal(usernamePage.submitted.length, 1)
  assert.deepEqual(passwordPage.submitted, [])
  assert.deepEqual(browser.tabMessages, [])
  assert.deepEqual(browser.injections.filter(job => job.args.includes(password)).map(job => job.target),
    [{ tabId: openedTab, documentIds: ['document-1'] }])
})

test('a lookalike origin gets no injection and a later toolbar click can retry', { timeout: 5000 }, async t => {
  const browser = await chromiumFixture(t, [{ url: 'https://login.microsoftonline.com.example.test/common/login' }])
  assert.equal(await stageOutlookLogin(email, password), true)
  await browser.click({ windowId })
  assert.equal((await browser.status).text, '!')
  await browser.click({ windowId })
  assert.equal(browser.opened.length, 2)
  assert.deepEqual(browser.injections, [])
})

test('top-level Microsoft email and password forms can submit to _top', () => {
  const usernamePage = signInDocument('email', { formTarget: '_top' })
  const passwordPage = signInDocument('password', { formTarget: '_blank', submitTarget: '_top' })
  for (const [doc, kind, value] of [[usernamePage, 'email', email], [passwordPage, 'password', password]]) {
    assert.equal(doc.run(outlookSignInPage, [kind, email]), kind)
    assert.deepEqual(doc.submitted, [])
    assert.equal(doc.run(outlookSignInPage, [kind, email, value]), 'submitted')
    assert.deepEqual(doc.submitted, [{ kind, value, events: ['input', 'change'] }])
  }
})

test('a form with a new or named browsing context as its effective target gets no credentials', () => {
  for (const options of [
    { formTarget: '_blank' },
    { formTarget: '_top', submitTarget: 'different-window' },
    { baseTarget: '_blank' },
    { formTarget: '_top', submitTarget: '', baseTarget: 'different-window' },
  ]) {
    const doc = signInDocument('password', options)
    assert.equal(doc.run(outlookSignInPage, ['password', email, password]), 'waiting')
    assert.deepEqual(doc.submitted, [])
  }
})

test('an OAuth form for a different redirect, a different POST origin and non-top frames get no credentials', () => {
  const wrongRedirect = signInDocument('email', {
    url: microsoftAuthorize.replace(encodeURIComponent(outlookMail), 'https://example.test'), formTarget: '_top',
  })
  const wrongPost = signInDocument('password', { formAction: 'https://example.test/common/login', formTarget: '_top' })
  const frame = signInDocument('password', { frame: true, formTarget: '_top' })
  assert.equal(wrongRedirect.run(outlookSignInPage, ['email', email, email]), 'continue')
  assert.equal(wrongPost.run(outlookSignInPage, ['password', email, password]), 'waiting')
  assert.equal(frame.run(outlookSignInPage, ['password', email, password]), 'continue')
  for (const doc of [wrongRedirect, wrongPost, frame]) assert.deepEqual(doc.submitted, [])
})

test('Microsoft Add email and other security verification remain in the current tab', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password')
  const browser = await chromiumFixture(t, [usernamePage, passwordPage, { url: 'https://account.live.com/proofs/Add' }])
  assert.equal(await stageOutlookLogin(email, password, recoveryEmail), true)
  await browser.click({ windowId })
  assert.deepEqual(await browser.status, { title: '请在当前页面继续 Outlook 登录', text: '!' })
  assert.equal(browser.opened.length, 1)
  assert.equal(passwordPage.submitted.length, 1)
  assert.equal(browser.injections.filter(job => job.args.includes(password)).length, 1)
  assert.deepEqual(browser.tabMessages, [])

  const verification = signInDocument('verify')
  assert.equal(verification.run(outlookSignInPage, ['result', email]), 'continue')
  assert.deepEqual(verification.submitted, [])
})

test('a recovery redirect before the bound account password step is left for the user', async t => {
  const browser = await chromiumFixture(t, [signInDocument('email'), { url: recoveryPrompt, hasRecoveryScript: true }])
  assert.equal(await stageOutlookLogin(email, password, recoveryEmail), true)
  await browser.click({ windowId })
  assert.deepEqual(browser.tabMessages, [])
  assert.equal((await browser.status).text, '!')
})

for (const [name, page] of [
  ['a visible recovery URL with a query', { url: recoveryPrompt + '?case=add', hasRecoveryScript: true }],
  ['a recovery URL hidden by host permissions', { hasRecoveryScript: true }],
  ['a hidden URL without a receiving script', {}],
]) {
  test('a toolbar login sends one address to its top frame for ' + name, { timeout: 5000 }, async t => {
    const loginPage = signInDocument('email')
    const passwordPage = signInDocument('password')
    const browser = await chromiumFixture(t, [loginPage, passwordPage, page])
    assert.equal(await stageOutlookLogin(email, password, recoveryEmail), true)
    assert.deepEqual(browser.tabMessages, [])
    await browser.click({ windowId })
    assert.equal(passwordPage.submitted.length, 1)
    assert.deepEqual(browser.tabMessages, [{
      tabId: openedTab, message: { type: 'outlook-login-recovery-next', email: recoveryEmail }, options: { frameId: 0 },
    }])
    assert.deepEqual(await browser.status, { title: '请在当前页面继续 Outlook 登录', text: '!' })
  })
}

test('a legacy credential without a recovery setting still signs in and hands off the prompt', { timeout: 5000 }, async t => {
  const passwordPage = signInDocument('password')
  const browser = await chromiumFixture(t, [signInDocument('email'), passwordPage, { url: recoveryPrompt }])
  browser.session.antOutlookLogin = { email, password }
  await browser.click({ windowId })
  assert.equal(passwordPage.submitted.length, 1)
  assert.deepEqual(browser.tabMessages, [])
  assert.equal((await browser.status).text, '!')
})

test('password rejection stops after one submission and differs from a handoff', { timeout: 5000 }, async t => {
  const usernamePage = signInDocument('email')
  const passwordPage = signInDocument('password')
  const error = signInDocument('error')
  const browser = await chromiumFixture(t, [usernamePage, passwordPage, error])
  assert.equal(await stageOutlookLogin(email, password, recoveryEmail), true)
  await browser.click({ windowId })
  assert.deepEqual(await browser.status, { title: 'Outlook 登录失败，请查看微软页面的提示', text: '!' })
  assert.equal(passwordPage.submitted.length, 1)
  assert.deepEqual(error.submitted, [])
  assert.deepEqual(browser.tabMessages, [])
})

test('only the top-level handoff page can stage one account and a runtime message cannot start it', async t => {
  const browser = await chromiumFixture(t)
  const request = { type: 'start-outlook-login', ticket: 'A'.repeat(32), email, password }
  assert.equal(await browser.send(request, browser.sender), undefined)
  assert.deepEqual(browser.session, {})
  globalThis.location = new URL(outlookMail)
  assert.equal(await stageOutlookLogin(email, password), false)
  globalThis.location = new URL(handoff)
  globalThis.window.top = {}
  assert.equal(await stageOutlookLogin(email, password), false)
  globalThis.window.top = globalThis.window
  assert.equal(await stageOutlookLogin('invalid account', password), false)
  assert.equal(await stageOutlookLogin(email, '  '), false)
  assert.deepEqual(browser.session, {})
  assert.equal(await stageOutlookLogin('previous@example.test', 'previous password', recoveryEmail), true)
  assert.equal(browser.session.outlookRecoveryNextEmail, recoveryEmail)
  assert.equal(await stageOutlookLogin(email, password, '', 'javascript:alert(1)'), true)
  assert.deepEqual(browser.session, { antOutlookLogin: { email, password }, outlookRecoveryNextEmail: '' })
  assert.equal(await stageOutlookLogin(email, password), true)
  assert.deepEqual(browser.session, { antOutlookLogin: { email, password }, outlookRecoveryNextEmail: '' })
  assert.deepEqual(browser.opened, [])
  assert.deepEqual(browser.injections, [])
})

test('manifest host permissions are limited to the Outlook and Microsoft sign-in origins', () => {
  assert.deepEqual(manifest.host_permissions, [
    'https://outlook.live.com/*',
    'https://login.microsoftonline.com/*',
    'https://login.live.com/*',
  ])
  assert.equal(manifest.externally_connectable, undefined)
  assert.equal(manifest.web_accessible_resources, undefined)
})
