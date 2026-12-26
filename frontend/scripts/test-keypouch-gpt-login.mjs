import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import vm from 'node:vm'
import { loginToChatGPT, verifyAfterChallenge } from '../../backend/internal/browser/builtinassets/keypouch-gpt/login.js'

const email = 'sample@example.test'
const password = ' sample $ & password '
const totpSecret = 'gezd-gnbv gy3tqojq gezdgnbv gy3tqojq='
const account = { email, password, totpSecret }
const auth = 'https://auth.openai.com'
const settings = 'https://chatgpt.com/settings/account'
const loginEntry = 'https://chatgpt.com/auth/login'
const loginWith = 'https://chatgpt.com/auth/login_with?state=fixture'
const authorize = auth + '/oauth/authorize?client_id=fixture'
const helpCollection = 'https://help.openai.com/en/collections/3742473-chatgpt'
const helpLogin = 'https://help.openai.com/auth/login?redirectTo=%2Fauth%2Flogin-success%3FreturnTo%3D%252Fen%252Fcollections%252F3742473-chatgpt'
const helpLogout = 'https://help.openai.com/auth/logout'
const tabId = 137

class Element {
  constructor(tag, props = {}) {
    Object.assign(this, { tag, innerText: '', name: '', type: '', autocomplete: '', isConnected: true, children: [], ancestor: null }, props)
  }
  get innerText() { return [this.ownText, ...this.children.filter(child => !child.hidden).map(child => child.innerText)].filter(Boolean).join('\n') }
  set innerText(value) { this.ownText = value }
  get nodeType() { return 1 }
  get childNodes() { return this.ownText ? [{ nodeType: 3, textContent: this.ownText }, ...this.children] : this.children }
  append(tag, props = {}) {
    const child = tag === 'input' ? new Input(tag, props) : new Element(tag, props)
    child.ancestor = this
    child.form = this.tag === 'form' ? this : this.form
    this.children.push(child)
    return child
  }
  get parentElement() { return this.ancestor }
  getAttribute(name) {
    const value = this[name === 'formaction' ? 'formAction' : name]
    return value == null || value === '' ? null : String(value)
  }
  hasAttribute(name) { return this.getAttribute(name) !== null }
  matches(selectors) {
    return selectors.split(',').some(selector => {
      const tag = selector.match(/^[\w-]+/)?.[0]
      if ((tag && this.tag !== tag) || selector.startsWith('.')) return false
      return Array.from(selector.matchAll(/\[([\w-]+)(?:(\^?\*?=)"([^"]+)")?\]/g)).every(([, attr, op, value]) => {
        const actual = this.getAttribute(attr)
        if (!op) return actual !== null
        if (op === '^=') return actual?.startsWith(value)
        if (op === '*=') return actual?.includes(value)
        return actual === value
      })
    })
  }
  closest(selector) { return this.matches(selector) ? this : this.ancestor?.closest(selector) || null }
  contains(node) { return node === this || Boolean(node?.ancestor && this.contains(node.ancestor)) }
  querySelectorAll(selector) { return this.children.flatMap(el => [...(el.matches(selector) ? [el] : []), ...el.querySelectorAll(selector)]) }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  getBoundingClientRect() { return this.hidden ? { width: 0, height: 0 } : { width: 80, height: 30 } }
  get elements() { return this.querySelectorAll('input,button') }
  checkValidity() { return true }
  dispatchEvent(event) { this.onEvent?.(event) }
  focus() { this.focused = true }
  click() { this.onClick?.() }
}

class Input extends Element {
  get value() { return this.textValue || '' }
  set value(value) { this.textValue = value }
}

class TestInputEvent extends Event {
  constructor(type, options) {
    super(type, options)
    this.data = options.data
    this.inputType = options.inputType
  }
}

function tabEvent() {
  const listeners = new Set()
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit(...args) { for (const listener of listeners) listener(...args) },
  }
}

// Chrome creates a fresh isolated world on navigation, rejects dead document
// IDs and serializes the injected function without the extension's closures.
function browser(t, spec) {
  const calls = [], clicks = [], edits = [], delays = [], workerDelays = [], urls = [], listeners = new Set()
  let serial = 0, page, now = 1_800_000_010_000
  const controller = new AbortController()
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => { delays.push(delay); now += Math.max(1000, delay); return setImmediate(fn) })
  t.mock.method(globalThis, 'clearTimeout', clearImmediate)
  const previousChrome = globalThis.chrome
  t.after(() => { if (previousChrome) globalThis.chrome = previousChrome; else delete globalThis.chrome })

  const endpoint = {
    runtime: {
      onMessage: { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener) },
      sendMessage: async message => {
        const sender = page
        if (message.type === 'keypouch-login-delay') {
          assert.deepEqual(Object.keys(message).sort(), ['delay', 'type'])
          workerDelays.push(message.delay)
          now += message.delay
          return new Promise(resolve => setImmediate(() => { if (sender.onInputWait?.(sender) !== false) resolve(true) }))
        }
        for (const listener of listeners) listener(message, { tab: { id: tabId }, frameId: 0, documentId: sender.id })
      },
    },
    tabs: {
      onRemoved: tabEvent(),
      onActivated: tabEvent(),
      get: async id => {
        assert.equal(id, tabId)
        page.onTabPoll?.(page)
        return { id, windowId: page.windowId ?? 1, incognito: page.incognito ?? false, url: page.url, pendingUrl: page.pendingUrl,
          status: 'complete', active: page.tabActive ?? page.world.document.visibilityState === 'visible' }
      },
      reload: async id => {
        assert.equal(id, tabId)
        assert.equal(page.url, settings)
        navigate(spec.accountSettings?.() || { kind: 'settings', text: 'Email\n' + email })
      },
      update: async (id, change) => {
        assert.equal(id, tabId)
        assert.equal(change.url, 'https://chatgpt.com/')
        spec.returnFromSignOut()
      },
    },
    scripting: { executeScript: async ({ target, world, func, args }) => {
      const [payload] = args
      assert.equal(target.tabId, tabId)
      assert.equal(world, 'ISOLATED')
      assert.ok(!JSON.stringify(payload).includes(totpSecret), 'TOTP seed entered the target document')
      assert.ok(payload.value !== password || payload.stage === 'password', 'password entered a different stage')
      if (payload.delay) assert.deepEqual(Object.keys(payload).sort(), ['delay', 'id'])
      if (payload.stage || payload.end || payload.delay || payload.passwordPageURL) assert.deepEqual(Object.keys(target).sort(), ['documentIds', 'tabId'])
      else assert.deepEqual(target.frameIds, [0])
      const current = page
      if (target.documentIds && target.documentIds[0] !== current.id) throw Error('Document replaced')
      const foreground = current.tabActive !== false && current.world.document.visibilityState === 'visible' && current.world.document.hasFocus()
      calls.push({ stage: payload.stage, value: payload.value, hasEmail: Object.hasOwn(payload, 'email'), url: current.url, foreground })
      const answer = await vm.runInContext('(' + func.toString() + ')(payload)', Object.assign(current.world, { payload }))
      current.onInject?.(answer, payload)
      if (current.loseSubmit && ['submitted', 'totpSubmitted'].includes(answer)) throw Error('Navigation destroyed the document')
      return [{ frameId: 0, documentId: current.id, result: answer }]
    } },
  }
  globalThis.chrome = endpoint
  function navigate(options) {
    const url = options.url || (options.kind === 'settings' ? settings : auth + '/log-in/' + (options.kind || ''))
    urls.push(url)
    const document = new Element('document')
    document.getElementById = id => document.querySelectorAll('[id]').find(el => el.id === id) || null
    document.readyState = 'complete'; document.title = options.title || ''
    document.baseURI = url; document.visibilityState = options.hidden ? 'hidden' : 'visible'; document.hasFocus = () => !options.background
    document.body = document.append('body')
    const main = document.body.append('main', { innerText: options.conversation ? '' : options.text || '' })
    if (options.heading) main.append('h1', { innerText: options.heading })
    if (options.conversation) main.append('article', { 'data-message-author-role': 'user', innerText: options.text })
    if (options.composer) main.append('div', { contenteditable: 'true', innerText: options.composer })
    if (options.alert) main.append('div', { role: 'alert', innerText: options.alert })
    if (options.iframe) main.append('iframe', { src: options.iframe })
    const callbacks = {}
    const win = { addEventListener: (event, cb) => { callbacks[event] = cb } }
    win.top = win
    document.addEventListener = win.addEventListener
    const location = { href: url, assign: dst => {
      if (dst === settings) navigate(spec.accountSettings?.() || { kind: 'settings', text: 'Email\n' + email })
      else if (dst === loginEntry) spec.restartLogin()
      else if (dst === 'https://chatgpt.com/' && spec.returnHome) spec.returnHome()
      else {
        try {
          const target = new URL(String(dst), auth)
          if (target.origin === auth && /^\/log-in\/password\/?$/.test(target.pathname)) {
            if (spec.openPasswordLogin) spec.openPasswordLogin(target.href)
            else navigate({ kind: 'password', url: target.href, text: email, next: spec.passwordNext || verified })
            return
          }
        } catch { /* record the unresolved address */ }
        urls.push(dst)
      }
    } }
    page = {
      url, id: 'doc-' + (++serial), main, callbacks, ...options,
      world: vm.createContext({ window: win, document, location, chrome: endpoint, HTMLInputElement: Input, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, Date, URL, Event, PointerEvent: Event, InputEvent: TestInputEvent, AbortController,
        getComputedStyle: () => ({}) }),
    }
    const sources = {
      email: { type: 'email', name: 'username' },
      password: { type: 'password', autocomplete: 'current-password' },
      totp: { type: 'text', autocomplete: 'one-time-code' },
    }
    if (sources[options.kind]) {
      page.form = main.append('form', { action: url, method: 'post', ...options.form })
      if (options.combined) page.companion = page.form.append('input', sources.email)
      page.field = page.form.append('input', { ...sources[options.kind], ...options.input })
      const button = page.form.append('button', { innerText: 'Continue', type: 'submit', ...options.button })
      page.field.onEvent = ev => {
        if (ev.type === 'input') edits.push({ kind: options.kind, value: page.field.value, data: ev.data, inputType: ev.inputType, focused: page.field.focused, at: now })
        options.onField?.(page, ev)
      }
      button.onClick = () => {
        clicks.push({ kind: options.kind, account: page.companion?.value, value: page.field.value, at: now })
        if (options.next) navigate(options.next)
      }
    }
    return page
  }
  navigate(spec)
  return {
    get page() { return page }, urls, clicks, edits, delays, workerDelays, calls, controller, navigate,
    restore: previous => { page = previous; urls.push(page.url) },
    activate: () => endpoint.tabs.onActivated.emit({ tabId }),
    close: () => endpoint.tabs.onRemoved.emit(tabId),
    run: (selected = account, getCurrentCode, options) => loginToChatGPT(tabId, selected, controller.signal, getCurrentCode, options),
  }
}

const verified = { kind: 'settings', text: 'Account\nEmail\n' + email }

test('the official device limit page completes the selected login and keeps the OpenAI tab', async t => {
  const limit = { url: auth + '/device-limit?auth_page=fixture', heading: 'Device limit reached' }
  const b = browser(t, { kind: 'password', text: email, next: limit })
  const outcome = await b.run()
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.verdict, 'success')
  assert.match(outcome.message, /设备数已达上限/)
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
  assert.deepEqual(b.urls, [auth + '/log-in/password', limit.url])
  assert.equal(await verifyAfterChallenge(tabId, email, b.controller.signal), 'deviceLimit')
})

test('a device limit after only the email step does not verify credentials', async t => {
  const limit = { url: auth + '/device-limit?auth_page=fixture', heading: 'Device limit reached' }
  const b = browser(t, { kind: 'email', next: limit })
  const outcome = await b.run()
  assert.deepEqual(b.clicks.map(click => click.kind), ['email'])
  assert.equal(outcome.deviceLimit, true)
  assert.equal(outcome.verdict, undefined)
})

test('a device limit after sending a local authenticator code is only a login result', async t => {
  const limit = { url: auth + '/device-limit', heading: 'Device limit reached' }
  const b = browser(t, { kind: 'totp', url: auth + '/mfa/totp', text: email, next: limit })
  const outcome = await b.run()
  assert.equal(outcome.deviceLimit, true)
  assert.equal(outcome.verdict, 'success')
  assert.deepEqual(b.clicks.map(click => click.kind), ['totp'])
})

test('a device limit address alone cannot confirm a login', async t => {
  const limit = { url: auth + '/device-limit?auth_page=fixture', heading: 'Device limit reached' }
  const b = browser(t, limit)
  const unverified = await b.run()
  assert.equal(unverified.status, 'manual')
  assert.equal(unverified.verdict, undefined)
  for (const page of [
    { ...limit, title: 'Session ended' },
    { ...limit, heading: 'Another message' },
    { ...limit, url: 'https://auth.openai.com.example.test/device-limit' },
  ]) {
    b.navigate({ kind: 'password', text: email, next: page })
    const outcome = await b.run()
    assert.equal(outcome.status, 'manual')
    assert.equal(outcome.verdict, undefined)
  }
})

function readonlyPasswordEmail(page, address = email) {
  const caption = page.form.append('label', { id: 'email-label', innerText: 'Email' })
  return page.form.append('input', { type: 'text', readOnly: true, value: address, 'aria-labelledby': caption.id })
}

test('a selected OAuth password document submits only its identified password and leaves the next page to the user', async t => {
  const passwordURL = auth + '/log-in/password?state=fixture'
  const next = { url: auth + '/mfa/totp', kind: 'totp', text: 'Authenticator app' }
  const b = browser(t, { url: passwordURL, kind: 'password', tabActive: false, button: { name: 'intent', value: 'validate' }, next })
  readonlyPasswordEmail(b.page)
  const selected = {
    email, password,
    get totpSecret() { assert.fail('password-only login read a second-factor secret') },
    get attempt() { assert.fail('password-only login accessed a result receipt') },
  }
  const outcome = await b.run(selected, () => assert.fail('password-only login requested a verification code'), { passwordPageDocumentId: b.page.id })
  assert.equal(outcome.status, 'submitted')
  assert.equal(outcome.verdict, undefined)
  assert.equal(outcome.waitForIdentity, undefined)
  assert.deepEqual(b.edits.map(edit => [edit.kind, edit.value, edit.inputType]), [['password', password, 'insertReplacementText']])
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
  assert.deepEqual(b.urls, [passwordURL, next.url])
  assert.ok(b.calls.every(call => call.url === passwordURL))
  assert.deepEqual(b.workerDelays, [])
})

test('a selected password document requires the displayed account and one same-page password submit', async t => {
  const passwordURL = auth + '/log-in/password'
  for (const [name, prepare] of [
    ['selected again by the user', page => { readonlyPasswordEmail(page); page.tabActive = true }],
    ['other account', page => { readonlyPasswordEmail(page, 'someone@example.test') }],
    ['hidden account', page => { readonlyPasswordEmail(page).hidden = true }],
    ['unspecified account', () => {}],
    ['editable account', page => { readonlyPasswordEmail(page).readOnly = false }],
    ['conflicting visible address', page => {
      readonlyPasswordEmail(page)
      page.form.append('input', { type: 'email', readOnly: true, value: 'different@example.test' })
    }],
    ['different submit intent', page => { readonlyPasswordEmail(page); page.form.querySelector('button').value = 'send_otp' }],
    ['ambiguous submit', page => { readonlyPasswordEmail(page); page.form.append('button', { type: 'submit', innerText: 'Continue' }) }],
    ['other POST destination', page => { readonlyPasswordEmail(page); page.form.action = auth + '/consent' }],
    ['GET override', page => { readonlyPasswordEmail(page); page.form.querySelector('button').formmethod = 'get' }],
    ['foreign form with local button', page => { readonlyPasswordEmail(page); page.form.action = 'https://other.example.test/'; page.form.querySelector('button').formAction = passwordURL }],
    ['subframe', page => { readonlyPasswordEmail(page); page.world.window.top = {} }],
  ]) {
    await t.test(name, async t => {
      const b = browser(t, { kind: 'password', url: passwordURL, tabActive: false, button: { name: 'intent', value: 'validate' } })
      prepare(b.page)
      let passwordReads = 0
      const selected = { email, get password() { passwordReads++; return password } }
      const outcome = await b.run(selected, undefined, { passwordPageDocumentId: b.page.id })
      assert.ok(['manual', 'mismatch'].includes(outcome.status))
      assert.equal(passwordReads, 0)
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
    })
  }
})

test('replaced documents, same-document navigation and trusted input stop the selected password step', async t => {
  const passwordURL = auth + '/log-in/password'
  for (const stage of ['stale document', 'replaced before filling', 'route changed before filling', 'trusted input after filling', 'route changed after filling', 'tab selected after filling', 'email changed after filling']) {
    await t.test(stage, async t => {
      const b = browser(t, { kind: 'password', url: passwordURL, tabActive: false, button: { name: 'intent', value: 'validate' } })
      const identity = readonlyPasswordEmail(b.page)
      const selectedPage = b.page
      const changeRoute = () => { selectedPage.url = selectedPage.world.location.href = auth + '/consent' }
      selectedPage.onInject = (report, payload) => {
        if (report === 'password' && !payload.stage) {
          if (stage === 'replaced before filling') b.navigate({ kind: 'password', url: passwordURL, text: email })
          if (stage === 'route changed before filling') changeRoute()
        }
        if (report === 'filled') {
          if (stage === 'trusted input after filling') selectedPage.callbacks.keydown({ isTrusted: true })
          if (stage === 'route changed after filling') changeRoute()
          if (stage === 'tab selected after filling') selectedPage.tabActive = true
          if (stage === 'email changed after filling') identity.value = 'different@example.test'
        }
      }
      const passwordPageDocumentId = stage === 'stale document' ? 'previous-doc' : selectedPage.id
      const outcome = await b.run(account, undefined, { passwordPageDocumentId })
      assert.equal(outcome.status, stage === 'email changed after filling' ? 'mismatch' : 'manual')
      assert.equal(b.edits.length, stage.endsWith('after filling') ? 1 : 0)
      assert.deepEqual(b.clicks, [])
      assert.ok(b.calls.filter(call => call.value !== undefined).every(call => call.url === passwordURL))
    })
  }
})

test('the configured instance waits for an existing switch or adds the selected account with one confirmed logout', async t => {
  const home = 'https://chatgpt.com/'
  const other = 'current@example.test'
  const second = 'second@example.test'
  for (const scenario of ['switch', 'add', 'full', 'expired', 'ambiguous']) {
    let switchAt, logoutCount = 0
    const b = browser(t, {
      url: home,
      accountSettings: () => ({ kind: 'settings', text: 'Email\n' + (switchAt !== undefined && Date.now() - switchAt < 4000 ? other : email) }),
      returnFromSignOut: () => {
        assert.equal(scenario, 'expired')
        const expired = b.navigate({ url: home })
        expired.main.append('button', { 'aria-label': 'Show sidebar' }).onClick = () => assert.fail('opened sidebar behind expired-session dialog')
        const modal = expired.main.append('div', { role: 'dialog' })
        modal.append('h2', { innerText: 'Your session has expired' })
        modal.append('button', { innerText: 'Log in' }).onClick = signIn
      },
    })
    const main = b.page.main
    const signIn = () => {
      const signedIn = { url: home, onTabPoll: ({ main }) => {
        if (main.querySelector('button')) return
        const collapsed = main.append('button', { 'aria-label': 'Show sidebar' })
        collapsed.onClick = () => {
          collapsed.hidden = true
          const drawer = main.append('div', { role: 'dialog' })
          drawer.append('button', { 'aria-label': 'Open profile menu' })
        }
      } }
      const page = b.navigate({ url: home, kind: 'email', next: { kind: 'password', text: email, next: signedIn } })
      page.main.role = 'dialog'
    }
    const sidebar = main.append('button', { 'aria-label': 'Show sidebar' })
    let sidebarClicks = 0, profileClicks = 0
    sidebar.onClick = () => {
      if (++sidebarClicks === 1) return // The site rendered before hydration.
      sidebar.hidden = true
      const profile = main.append('button', { 'aria-label': 'Open profile menu', innerText: 'Current account' })
      profile.onEvent = event => {
        assert.equal(event.type, 'pointerdown')
        if (++profileClicks === 1) return
        const menu = main.append('div', { role: 'menu' })
        const workspace = menu.append('div', { role: 'menuitem', 'aria-haspopup': 'menu', innerText: 'Current account Plus' })
        menu.append('div', { role: 'menuitem', innerText: 'Settings' })
        menu.append('div', { role: 'menuitem', innerText: 'Log out' }).onClick = () => assert.fail('logged out')
        workspace.onClick = () => {
          const accounts = main.append('div', { role: 'menu' })
          accounts.append('div', { role: 'menuitem', 'aria-current': 'true', innerText: 'Current account\n' + other })
          if (scenario === 'switch') {
            accounts.append('div', { role: 'menuitem', 'aria-label': email, innerText: 'Selected account' }).onClick = () => {
              assert.equal(switchAt, undefined)
              switchAt = Date.now()
              const switched = b.navigate({ url: home })
              switched.main.append('button', { 'aria-label': 'Open profile menu' })
            }
            return
          }
          if (scenario !== 'add') accounts.append('div', { role: 'menuitem', innerText: 'Other account\n' + second })
          accounts.append('div', { role: 'menuitem', innerText: 'Add account' }).onClick = () => {
            if (scenario === 'add') {
              signIn()
              return
            }
            const dialog = main.append('div', { role: 'dialog', innerText: 'Choose an account to log out' })
            const active = dialog.append('button', { innerText: 'Current account\n' + other, 'aria-pressed': 'true' })
            active.onClick = () => assert.fail('selected the active account for logout')
            const spare = dialog.append('button', { innerText: 'Other account\n' + (scenario === 'ambiguous' ? 'unexpected@example.test' : second), 'aria-pressed': 'false' })
            spare.onClick = () => {
              spare['aria-pressed'] = 'true'
              active['aria-pressed'] = 'false'
            }
            dialog.append('button', { innerText: 'Log out and continue' }).onClick = () => {
              assert.notEqual(scenario, 'ambiguous')
              assert.equal(spare['aria-pressed'], 'true')
              assert.equal(active['aria-pressed'], 'false')
              logoutCount++
              if (scenario === 'expired') {
                const failure = b.navigate({ url: home + 'auth/logout', text: 'We couldn’t log you out. Please try again' })
                failure.main.append('button', { innerText: 'Log out' }).onClick = () => assert.fail('retried logout')
              } else {
                signIn()
              }
            }
          }
        }
      }
    }
    const outcome = await b.run(account, undefined, { useAccountSwitcher: true })
    assert.equal(sidebarClicks, 2)
    assert.equal(profileClicks, 2)
    assert.equal(logoutCount, ['full', 'expired'].includes(scenario) ? 1 : 0)
    if (scenario === 'ambiguous') {
      assert.equal(outcome.status, 'manual')
      assert.match(outcome.message, /两个 ChatGPT 账号/)
      assert.deepEqual(b.clicks, [])
    } else {
      assert.equal(outcome.status, 'success', scenario)
      assert.deepEqual(b.clicks.map(click => click.kind), scenario === 'switch' ? [] : ['email', 'password'])
      if (scenario === 'switch') assert.ok(b.urls.filter(url => url === settings).length > 1)
      else assert.equal(b.clicks[0].value, email)
    }
    t.mock.restoreAll()
  }
})

// The official switcher opens from the profile button. Its account/workspace
// submenu can be hover-only even though its Add account item accepts a click.
function sameAccountSwitcher(b, identities, addAccount, { hoverOnly = false, currentWorkspace = false, openLogout } = {}) {
  const actions = []
  const { main } = b.page
  const profile = main.append('button', { 'data-testid': 'accounts-profile-button' })
  profile.onEvent = event => {
    if (event.type !== 'pointerdown' || main.querySelector('[role="menu"]')) return
    const menu = main.append('div', { role: 'menu' })
    menu.append('div', { role: 'menuitem', innerText: 'Settings' })
    const logout = menu.append('div', { role: 'menuitem', innerText: 'Log out' })
    logout.onClick = () => actions.push('logout')
    if (openLogout) {
      logout['aria-haspopup'] = 'menu'
      logout.onEvent = event => {
        if (event.type !== 'pointermove' || logout['aria-expanded'] === 'true') return
        logout['aria-expanded'] = 'true'
        main.children = main.children.filter(node => node.role !== 'menu' || node === menu)
        openLogout(logout)
      }
    }
    const workspace = menu.append('div', { role: 'menuitem', 'aria-haspopup': 'menu', innerText: 'Personal workspace' })
    const open = () => {
      if (workspace['aria-expanded'] === 'true') return
      workspace['aria-expanded'] = 'true'
      const choices = main.append('div', { role: 'menu' })
      if (currentWorkspace) {
        choices.append('div', { role: 'menuitem', 'aria-current': 'true', innerText: 'Personal workspace' })
          .onClick = () => actions.push('switch-workspace')
      }
      for (const [index, identity] of identities.entries()) {
        const current = currentWorkspace ? {} : { 'aria-current': index === 0 ? 'true' : 'false' }
        const row = choices.append('div', { role: 'menuitem', ...current })
        row.append('span', { innerText: 'Personal account' })
        row.append('span', { innerText: identity })
        row.onClick = () => actions.push('switch')
      }
      choices.append('div', { role: 'menuitem', innerText: 'Add account' }).onClick = () => {
        actions.push('add')
        addAccount?.()
      }
    }
    workspace.onEvent = event => { if (event.type === 'pointermove') open() }
    if (!hoverOnly) workspace.onClick = open
  }
  return actions
}

function fullAccountSwitcher(b, current, spare, onLogout, { onCancel, cancelCount = 1, formCancel, openLogout } = {}) {
  return sameAccountSwitcher(b, [current, spare], () => {
    const { main } = b.page
    main.children = main.children.filter(node => node.role !== 'menu')
    const dialog = b.page.main.append('div', { role: 'dialog', innerText: 'Choose an account to log out' })
    const active = dialog.append('button', { innerText: `Current account\n${current}`, 'aria-pressed': 'true' })
    active.onClick = () => assert.fail('selected the current account for logout')
    const inactive = dialog.append('button', { innerText: `Spare account\n${spare}`, 'aria-pressed': 'false' })
    inactive.onClick = () => {
      inactive['aria-pressed'] = 'true'
      active['aria-pressed'] = 'false'
    }
    const cancelParent = formCancel ? dialog.append('form') : dialog
    for (let i = 0; i < cancelCount; i++) {
      cancelParent.append('button', { innerText: 'Cancel', ...formCancel }).onClick = () => {
        main.children = []
        onCancel?.()
      }
    }
    dialog.append('button', { innerText: 'Log out and continue' }).onClick = () => {
      assert.equal(inactive['aria-pressed'], 'true')
      onLogout()
    }
  }, { openLogout })
}

test('a desktop refund cancels the capacity dialog and only signs out the verified inactive account', async t => {
  const home = 'https://chatgpt.com/'
  const current = 'current@example.test'
  const spare = 'spare@example.test'
  const changed = 'changed@example.test'
  const formCases = { 'form button': { type: 'button' }, 'form submit': { type: 'submit' }, 'form without type': {} }
  for (const scenario of ['matching menus', ...Object.keys(formCases), 'missing Cancel', 'duplicate Cancel', 'current changed', 'spare changed',
    'unrelated menu', 'different logout address', 'duplicate logout entry']) {
    await t.test(scenario, async t => {
      const b = browser(t, { url: home })
      const clicks = []
      let rechecked, returned
      const openLogout = trigger => {
        trigger['aria-controls'] = scenario === 'unrelated menu' ? 'other-menu' : 'logout-menu'
        const menu = b.page.main.append('div', { role: 'menu', id: 'logout-menu' })
        const labels = [current, scenario === 'different logout address' ? changed : spare, 'all accounts']
        if (scenario === 'duplicate logout entry') labels.push(spare)
        for (const label of labels) {
          menu.append('div', { role: 'menuitem', innerText: 'Log out of ' + label }).onClick = () => {
            clicks.push(label)
            if (label !== spare) return
            b.navigate({ url: home })
            returned = sameAccountSwitcher(b, [current], () => {
              b.navigate({ kind: 'email', next: { kind: 'password', text: email, next: verified } })
            })
          }
        }
      }
      const cancelCount = scenario === 'missing Cancel' ? 0 : scenario === 'duplicate Cancel' ? 2 : 1
      const canCancel = cancelCount === 1 && scenario !== 'form submit' && scenario !== 'form without type'
      const actions = fullAccountSwitcher(b, current, spare, () => clicks.push('confirm'), {
        cancelCount, formCancel: formCases[scenario], openLogout,
        onCancel() {
          clicks.push('cancel')
          const accounts = scenario === 'current changed' ? [spare, current] : [current, scenario === 'spare changed' ? changed : spare]
          rechecked = sameAccountSwitcher(b, accounts, undefined, { openLogout })
        },
      })
      const outcome = await b.run(account, undefined, { useAccountSwitcher: true, desktopRefund: true })
      assert.deepEqual(actions, ['add'])
      assert.deepEqual(rechecked, canCancel ? [] : undefined)
      if (scenario === 'matching menus' || scenario === 'form button') {
        assert.deepEqual(clicks, ['cancel', spare])
        assert.deepEqual(returned, ['add'])
        assert.equal(outcome.status, 'success', outcome.message)
        assert.deepEqual(b.clicks.map(({ value }) => value), [email, password])
        assert.ok(b.urls.includes(settings))
      } else {
        assert.deepEqual(clicks, canCancel ? ['cancel'] : [])
        assert.equal(outcome.status, 'manual')
        assert.match(outcome.message, /两个 ChatGPT 账号/)
        assert.deepEqual(b.edits, [])
      }
    })
  }
})

test('returning home after logout reopens Add account once without repeating logout', async t => {
  const home = 'https://chatgpt.com/'
  const current = 'current@example.test'
  const spare = 'spare@example.test'
  for (const scenario of ['one slot available', 'capacity prompt returns', 'site redirects', 'direct return']) {
    await t.test(scenario, async t => {
      const stillFull = scenario === 'capacity prompt returns'
      let logouts = 0, returnedActions, forcedReturns = 0
      const returnHome = () => {
        b.navigate({ url: home })
        returnedActions = stillFull
          ? fullAccountSwitcher(b, current, spare, logout)
          : sameAccountSwitcher(b, [current], () => b.navigate({ kind: 'email', next: { kind: 'password', text: email, next: verified } }))
      }
      const logout = () => {
        logouts++
        if (scenario === 'direct return') return returnHome()
        let polls = 0
        b.navigate({ url: home + 'auth/logout?fixture=1', onTabPoll() {
          if (scenario === 'site redirects' && ++polls === 4) returnHome()
        } })
      }
      const b = browser(t, {
        url: home,
        returnFromSignOut() {
          forcedReturns++
          returnHome()
        },
      })
      const actions = fullAccountSwitcher(b, current, spare, logout)
      const outcome = await b.run(account, undefined, { useAccountSwitcher: true })
      assert.equal(logouts, 1)
      assert.equal(forcedReturns, scenario === 'site redirects' || scenario === 'direct return' ? 0 : 1)
      assert.deepEqual(actions, ['add'])
      assert.deepEqual(returnedActions, ['add'])
      if (stillFull) {
        assert.equal(outcome.status, 'manual')
        assert.match(outcome.message, /两个 ChatGPT 账号/)
        assert.deepEqual(b.edits, [])
      } else {
        assert.equal(outcome.status, 'success', outcome.message)
        assert.deepEqual(b.clicks.map(({ value }) => value), [email, password])
        assert.ok(b.urls.includes(settings))
      }
    })
  }
})

test('a ChatGPT session-expired page clicks Log in before continuing', async t => {
  const b = browser(t, {
    url: 'https://chatgpt.com/c/fixture-chat',
    heading: 'Your session has expired',
    text: 'Your session has expired\nPlease log in again to continue',
  })
  b.page.main.append('button', { innerText: 'Log in', 'data-testid': 'login-button' }).onClick = () => {
    b.navigate({ kind: 'email', url: loginEntry, next: { kind: 'password', text: email, next: verified } })
  }
  const outcome = await b.run()
  assert.equal(outcome.status, 'success', outcome.message)
  assert.deepEqual(b.clicks.map(click => click.kind), ['email', 'password'])
})

test('an expired session needs a separate Log in on the guest homepage after logout', async t => {
  const home = 'https://chatgpt.com/'
  const logout = home + 'auth/logout?logout_navigation=fixture'
  for (const scenario of ['site redirects', 'logout stalls', 'expired prompt stays']) {
    await t.test(scenario, async t => {
      const actions = []
      const guest = () => {
        const page = b.navigate({ url: home })
        page.main.append('button', { innerText: 'Log in', 'data-testid': 'login-button' }).onClick = () => {
          actions.push('guest')
          b.navigate({ kind: 'email', url: loginEntry, next: { kind: 'password', text: email, next: verified } })
        }
      }
      const b = browser(t, {
        url: home,
        returnFromSignOut() {
          actions.push('return home')
          guest()
        },
      })
      const host = scenario === 'site redirects' ? b.page.world.document.body : b.page.main
      const dialog = host.append('div', { role: 'dialog', innerText: 'Your session has expired\nPlease log in again to continue' })
      dialog.append('button', { innerText: 'Log in' }).onClick = () => {
        actions.push('expired')
        if (scenario === 'expired prompt stays') return
        let polls = 0
        b.navigate({ url: logout, onTabPoll() {
          if (scenario === 'site redirects' && ++polls === 3) guest()
        } })
      }
      const outcome = await b.run()
      if (scenario === 'expired prompt stays') {
        assert.equal(outcome.status, 'manual')
        assert.deepEqual(actions, ['expired'])
        assert.deepEqual(b.edits, [])
        return
      }
      assert.deepEqual(actions, scenario === 'site redirects' ? ['expired', 'guest'] : ['expired', 'return home', 'guest'])
      assert.equal(outcome.verdict, 'success', outcome.message)
      assert.deepEqual(b.clicks.map(({ value }) => value), [email, password])
      assert.deepEqual(b.urls, [home, logout, home, loginEntry, auth + '/log-in/password', settings, home])
    })
  }
})

test('Incorrect code stops login immediately and only a submitted authenticator code gets a 2FA receipt', async t => {
  const message = 'Incorrect code. Please try again.'
  for (const scenario of ['inline', 'alert', 'already visible', 'email verification']) {
    await t.test(scenario, async t => {
      const inbox = scenario === 'email verification'
      const preexisting = inbox || scenario === 'already visible'
      const url = auth + (inbox ? '/email-verification' : '/mfa-challenge/fixture')
      const b = browser(t, {
        kind: 'totp', url, text: email + '\n' + (inbox ? 'Check your inbox' : 'Check your authenticator app'),
      })
      const { main, form } = b.page
      const showError = () => main.append('div', { role: scenario === 'alert' ? 'alert' : undefined, innerText: message })
      if (preexisting) showError()
      let submits = 0
      form.querySelector('button').onClick = () => { submits++; showError() }
      const outcome = await b.run({ ...account, attempt: 'a'.repeat(32) })
      assert.equal(outcome.status, 'failed', outcome.message)
      assert.equal(outcome.verdict, preexisting ? undefined : 'totp_rejected')
      assert.equal(outcome.waitForIdentity, undefined)
      assert.match(outcome.message, /已停止/)
      assert.doesNotMatch(outcome.message, /已标记|已保存/)
      assert.equal(submits, preexisting ? 0 : 1)
      assert.equal(b.edits.length, preexisting ? 0 : 6)
      assert.deepEqual(b.urls, [url])
    })
  }
})

test('an unexpected ChatGPT logout page recovers into a fresh password login', async t => {
  const b = browser(t, {
    url: 'https://chatgpt.com/auth/logout?logout_navigation=fixture',
    returnFromSignOut: () => {
      b.navigate({ kind: 'email', url: loginEntry, next: { kind: 'password', text: email, next: verified } })
    },
  })
  const outcome = await b.run()
  assert.equal(outcome.status, 'success', outcome.message)
  assert.deepEqual(b.clicks.map(click => click.kind), ['email', 'password'])
})

test('signup recovery can reopen Add account after a fresh login redirects to the signed-in homepage', async t => {
  const home = 'https://chatgpt.com/'
  const current = 'current@example.test'
  const spare = 'spare@example.test'
  const prompt = loginEntry + '?next=' + encodeURIComponent('/?account_switch=true')
  const verification = {
    kind: 'totp', url: auth + '/email-verification?auth_page=initial',
    text: 'Check your inbox\nEnter the verification code to create your account', loseSubmit: true,
  }
  let restarts = 0, logouts = 0, recoveryActions
  const b = browser(t, {
    url: home,
    accountSettings: () => ({ kind: 'settings', text: 'Email\n' + (b.clicks.some(click => click.kind === 'password') ? email : current) }),
    restartLogin() {
      restarts++
      b.navigate({ url: loginEntry, onTabPoll() {
        b.navigate({ url: home })
        recoveryActions = sameAccountSwitcher(b, [current], () => {
          b.navigate({ kind: 'email', url: prompt, next: { kind: 'password', text: email, next: verified } })
        })
      } })
    },
  })
  const actions = fullAccountSwitcher(b, current, spare, () => {
    logouts++
    b.navigate({ kind: 'email', url: prompt, next: verification })
  })
  const sendMessage = globalThis.chrome.runtime.sendMessage
  globalThis.chrome.runtime.sendMessage = async message => {
    if (message.stage !== 'restartLogin') return sendMessage(message)
  }

  const outcome = await b.run(account, undefined, { useAccountSwitcher: true })
  assert.equal(outcome.status, 'success', outcome.message)
  assert.equal(outcome.verdict, 'success')
  assert.equal(restarts, 1)
  assert.equal(logouts, 1)
  assert.deepEqual(actions, ['add'])
  assert.deepEqual(recoveryActions, ['add'])
  assert.deepEqual(b.clicks.map(({ value }) => value), [email, email, password])
  assert.deepEqual(b.urls, [home, prompt, verification.url, loginEntry, home, prompt, auth + '/log-in/password', settings, home])
  assert.ok(!b.calls.some(call => call.url === loginEntry), 'the fresh public login entry redirected before inspection')
  assert.ok(!b.calls.some(call => call.url === verification.url && call.value !== undefined))
})

test('an explicit first-party re-login waits for Add account navigation to commit before submitting email, password and authenticator once', async t => {
  const home = 'https://chatgpt.com/'
  const menus = []
  let pendingEmailNavigation = false, pendingPolls = 0, prematureSettings = 0
  const b = browser(t, {
    url: home,
    accountSettings: () => {
      if (pendingEmailNavigation) prematureSettings++
      return verified
    },
    returnHome: () => {
      b.navigate({ url: home })
      renderMenu()
    },
  })
  const prompt = loginEntry + '?next=' + encodeURIComponent('/?account_switch=true&account_switch_login=offline-fixture')
  function openEmailForm() {
    // tabs.get publishes the destination while the original signed-in DOM,
    // including its profile button, is still available for script execution.
    pendingEmailNavigation = true
    b.page.pendingUrl = prompt
    b.page.onTabPoll = () => {
      if (++pendingPolls < 3) return
      pendingEmailNavigation = false
      b.navigate({ kind: 'email', url: prompt, next: {
        kind: 'password', url: auth + '/log-in/password', text: email, next: {
          kind: 'totp', url: auth + '/mfa-challenge/fixture', text: 'Check your authenticator app', next: verified,
        },
      } })
    }
  }
  function renderMenu() {
    menus.push(sameAccountSwitcher(b, [email], openEmailForm, { hoverOnly: true, currentWorkspace: true }))
  }
  renderMenu()
  let codeRequests = 0
  const outcome = await b.run({ email, password }, async () => {
    codeRequests++
    return { value: '016432', expires: Date.now() + 30000 }
  }, { reauthenticateSameAccount: true })
  assert.equal(prematureSettings, 0, 'the old homepage must not interrupt the pending Add account navigation')
  assert.equal(pendingPolls, 3)
  assert.equal(outcome.status, 'success')
  assert.match(outcome.message, /重新登录.*核对账号邮箱/)
  assert.deepEqual(menus.flat(), ['add'])
  assert.deepEqual(b.clicks.map(({ kind, value }) => [kind, value]), [['email', email], ['password', password], ['totp', '016432']])
  assert.equal(codeRequests, 1)
  assert.deepEqual(b.urls, [home, settings, home, prompt, auth + '/log-in/password', auth + '/mfa-challenge/fixture', settings, home])
})

test('a cancelled Add account navigation cannot verify the unchanged homepage as a reused login', async t => {
  const home = 'https://chatgpt.com/'
  const b = browser(t, { url: home })
  let polls = 0
  const actions = sameAccountSwitcher(b, [email], () => {
    b.page.pendingUrl = loginEntry
    b.page.onTabPoll = page => {
      if (++polls === 2) {
        page.pendingUrl = undefined
        page.onTabPoll = undefined
      }
    }
  })
  const outcome = await b.run(account, undefined, { reauthenticateSameAccount: true })
  assert.notEqual(outcome.status, 'success')
  assert.equal(outcome.verdict, undefined)
  assert.deepEqual(actions, ['add'])
  assert.deepEqual(b.urls, [home])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('a workspace current marker cannot authenticate an unmarked email or authorize a changed account menu', async t => {
  const home = 'https://chatgpt.com/', other = 'other@example.test'
  for (const current of [other, email]) {
    await t.test(current === email ? 'menu changed after settings verification' : 'settings identified a different account', async t => {
      const menus = []
      const b = browser(t, { url: home, accountSettings: () => ({ kind: 'settings', text: 'Email\n' + current }), returnHome: () => {
        b.navigate({ url: home })
        menus.push(sameAccountSwitcher(b, [other], undefined, { currentWorkspace: true }))
      } })
      menus.push(sameAccountSwitcher(b, [email], undefined, { currentWorkspace: true }))
      const outcome = await b.run(account, undefined, { reauthenticateSameAccount: true })
      assert.equal(outcome.status, 'mismatch')
      assert.deepEqual(b.urls, current === email ? [home, settings, home] : [home, settings])
      assert.deepEqual(menus.flat(), [])
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
    })
  }
})

test('an explicit first-party re-login leaves foreign callbacks and app consent pages untouched', async t => {
  for (const url of [auth + '/log-in/password?redirect_uri=https%3A%2F%2Fapp.example.test%2Fcallback', auth + '/consent']) {
    await t.test(new URL(url).pathname, async t => {
      const b = browser(t, { url: 'https://chatgpt.com/' })
      const actions = sameAccountSwitcher(b, [email], () => b.navigate({ kind: 'password', text: email, url }))
      assert.equal((await b.run(account, undefined, { reauthenticateSameAccount: true })).status, 'manual')
      assert.deepEqual(actions, ['add'])
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
    })
  }
})

test('a normal matching-account login and a re-login returned directly to settings both preserve the existing session', async t => {
  for (const explicit of [false, true]) {
    await t.test(explicit ? 'site reused its session after Add account' : 'ordinary login reused the current account', async t => {
      const b = browser(t, { url: 'https://chatgpt.com/' })
      const actions = sameAccountSwitcher(b, [email], () => b.navigate(verified))
      const outcome = await b.run(account, undefined, explicit ? { reauthenticateSameAccount: true } : { useAccountSwitcher: true })
      assert.equal(outcome.status, 'success')
      assert.deepEqual(actions, explicit ? ['add'] : [])
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
      if (explicit) {
        assert.match(outcome.message, /沿用|已有.*会话/)
        assert.equal(outcome.verdict, undefined)
      }
    })
  }
})

test('an explicit re-login stops before switching accounts or confirming a capacity logout', async t => {
  const other = 'other@example.test'
  for (const [name, identities, expected, capacity] of [
    ['different current account', [other], 'mismatch', false],
    ['multiple accounts already signed in', [email, other], 'manual', false],
    ['capacity confirmation appeared after Add account', [email], 'manual', true],
  ]) {
    await t.test(name, async t => {
      const b = browser(t, { url: 'https://chatgpt.com/' })
      const actions = sameAccountSwitcher(b, identities, () => {
        if (!capacity) return
        const dialog = b.page.main.append('div', { role: 'dialog', innerText: 'Choose an account to log out' })
        for (const identity of [email, other]) {
          dialog.append('button', { innerText: 'Personal account\n' + identity }).onClick = () => actions.push('select-for-logout')
        }
        dialog.append('button', { innerText: 'Log out and continue' }).onClick = () => actions.push('confirm-logout')
      })
      const outcome = await b.run(account, undefined, { reauthenticateSameAccount: true })
      assert.equal(outcome.status, expected)
      assert.deepEqual(actions, capacity ? ['add'] : [])
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
    })
  }
})

test('the two committed sign-in redirects only observe the page before reaching the identified password form', async t => {
  const home = 'https://chatgpt.com/'
  const b = browser(t, { url: home, kind: 'email', form: { action: loginWith } })
  b.page.main.role = 'dialog'
  const homeButton = b.page.form.querySelector('button')
  const submitEmail = homeButton.onClick
  homeButton.onClick = () => {
    submitEmail()
    b.navigate({ kind: 'password', url: loginWith, onInject: (stage, request) => {
      if (request.stage || request.end) return
      b.navigate({ kind: 'email', url: authorize, onInject: (stage, request) => {
        if (!request.stage && !request.end) b.navigate({ kind: 'password', text: email, next: verified })
      } })
    } })
  }
  assert.equal((await b.run()).status, 'success')
  assert.deepEqual(b.urls, [home, loginWith, authorize, auth + '/log-in/password', settings, home])
  assert.deepEqual(b.clicks.map(click => click.kind), ['email', 'password'])
  assert.ok(!b.calls.some(call => [loginWith, authorize].includes(call.url) && (call.stage || call.value || call.hasEmail)))
})

test('redirects reached without a prior email share one timeout and ignore actionable fields', async t => {
  const b = browser(t, {})
  const start = Date.now()
  let firstPagePolls = 0
  const first = b.navigate({ kind: 'email', url: loginWith, onInject: (stage, request) => {
    if (request.stage || request.end || ++firstPagePolls !== 8) return
    const second = b.navigate({ kind: 'email', url: authorize })
    second.form.append('input', { type: 'password', autocomplete: 'current-password' })
  } })
  first.main.append('button', { innerText: 'Log in' }).onClick = () => assert.fail('clicked the redirect')
  const outcome = await b.run()
  assert.equal(outcome.status, 'manual')
  assert.match(outcome.message, /跳转/)
  assert.deepEqual(b.urls.slice(-2), [loginWith, authorize])
  assert.ok(Date.now() - start >= 12000 && Date.now() - start <= 15000)
  assert.deepEqual(b.clicks, [])
  assert.deepEqual(b.edits, [])
  assert.ok(!b.calls.some(call => call.stage || call.value || call.hasEmail))
})

test('an explicit redirect retry continues late navigation with the same account and submission state', async t => {
  const b = browser(t, { kind: 'email', next: { url: authorize, hidden: true } })
  const outcome = await b.run(account, undefined, { onRedirectStalled: async signal => {
    assert.equal(signal.aborted, false)
    assert.deepEqual(b.clicks.map(click => click.kind), ['email'])
    b.navigate({ kind: 'totp', text: 'Check your authenticator app', next: verified })
    return true
  } })
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.verdict, 'totp_verified')
  assert.deepEqual(b.clicks.map(click => click.kind), ['email', 'totp'])
  assert.equal(b.urls.filter(url => url === authorize).length, 1)
  assert.ok(!b.calls.some(call => call.url === authorize && (call.stage || call.hasEmail)))
})

test('a redirect retry never resends a password when the previous form returns', async t => {
  const next = { kind: 'password', text: email, next: { url: authorize, hidden: true } }
  const b = browser(t, next)
  const outcome = await b.run(account, undefined, { onRedirectStalled: async () => {
    b.navigate(next)
    return true
  } })
  assert.equal(outcome.status, 'manual')
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
})

test('a paused redirect ends on manual takeover, tab closure, cancellation or expiry', async t => {
  for (const [action, expected] of [
    [b => b.activate(), /已停止自动填写/],
    [b => b.close(), /无法访问此次登录的标签页/],
    [b => b.controller.abort(), /已停止自动填写/],
    [b => b.page.callbacks.pointerdown({ isTrusted: true }), /登录页面收到了输入或点击/],
    [(_b, expiry) => expiry.abort(), /登录跳转未完成/],
  ]) {
    const expiry = new AbortController()
    t.mock.method(AbortSignal, 'timeout', () => expiry.signal)
    const b = browser(t, { url: authorize, hidden: true })
    const outcome = await b.run(account, undefined, { onRedirectStalled: signal => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(false), { once: true })
      action(b, expiry)
    }) })
    assert.match(outcome.message, expected)
    assert.deepEqual(b.clicks, [])
    assert.deepEqual(b.edits, [])
    t.mock.restoreAll()
  }
})

test('a challenge or trusted user interaction stops the read-only redirects', async t => {
  const b = browser(t, {})
  for (const url of [loginWith, authorize]) {
    b.navigate({ url, kind: 'email', text: 'Please verify you are human' })
    assert.match((await b.run()).message, /人机验证/)
    b.navigate({ url, kind: 'email', iframe: 'https://challenges.cloudflare.com/turnstile/example' })
    assert.match((await b.run()).message, /人机验证/)
    b.navigate({ url, kind: 'email', onInject: (stage, request) => {
      if (!request.stage && !request.end) b.page.callbacks.pointerdown({ isTrusted: true })
    } })
    assert.match((await b.run()).message, /停止/)
  }
  assert.ok(!b.calls.some(call => call.stage || call.value))
})

test('a late redirect is still constrained by the original overall login deadline', async t => {
  const b = browser(t, { url: 'https://chatgpt.com/' })
  const began = Date.now()
  b.page.onInject = (stage, request) => {
    if (!request.end && stage === 'waiting' && Date.now() - began >= 85000) b.navigate({ url: authorize, kind: 'email' })
  }
  assert.match((await b.run()).message, /跳转/)
  assert.equal(Date.now() - began, 90000)
  assert.deepEqual(b.clicks, [])
  assert.ok(!b.calls.some(call => call.url === authorize && (call.stage || call.hasEmail || call.value)))
})

test('redirects cannot authorize the next password, change origins or restart an interrupted email', async t => {
  const b = browser(t, {})
  for (const [changes, status] of [[{ text: 'other@example.test' }, 'mismatch'], [{ form: { method: 'get' } }, 'manual']]) {
    b.navigate({ url: authorize, onInject: (stage, request) => {
      if (!request.end) b.navigate({ kind: 'password', text: email, ...changes })
    } })
    assert.equal((await b.run()).status, status)
  }
  for (const url of ['https://chatgpt.com/auth/login_with/extra', 'https://chatgpt.com/oauth/authorize', auth + '/oauth/authorize/extra', 'https://other.example.test/oauth/authorize']) {
    b.navigate({ kind: 'password', url, text: email })
    const before = Date.now()
    const outcome = await b.run()
    assert.equal(outcome.status, 'manual')
    assert.doesNotMatch(outcome.message, /登录跳转/)
    assert.ok(Date.now() - before < 1000)
  }
  assert.ok(!b.calls.some(call => call.value))
  const page = b.navigate({ url: 'https://chatgpt.com/auth/login', kind: 'email', onField: (current, event) => {
    if (event.type === 'input') {
      current.url = loginWith
      current.world.location.href = loginWith
    }
  } })
  assert.match((await b.run()).message, /停止/)
  assert.equal(page.field.value, email[0])
  assert.deepEqual(b.clicks, [])
  assert.ok(!b.calls.some(call => call.url === loginWith && (call.value || call.hasEmail)))
})

test('a verification code is needed only for an authenticator challenge', async t => {
  const selected = { email, password }
  const b = browser(t, { kind: 'password', text: email, next: {
    kind: 'totp', url: auth + '/mfa/totp', text: 'Enter the code from your authenticator app', next: verified,
  } })
  let requests = 0
  const getCurrentCode = async signal => {
    assert.equal(signal, b.controller.signal)
    assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
    requests++
    return { value: '046128', expires: Date.now() + 30000 }
  }
  assert.equal((await b.run(selected, getCurrentCode)).status, 'success')
  assert.equal(requests, 1)
  assert.equal(b.clicks[1].value, '046128')
  b.navigate({ kind: 'totp', url: auth + '/email-verification', text: 'Check your inbox for the code' })
  assert.equal((await b.run(selected, getCurrentCode)).status, 'success')
  assert.equal(requests, 1)
  assert.equal(b.clicks.at(-1).kind, 'password')
})

test('email verification waits beyond six seconds for the password link, then continues through password and TOTP', async t => {
  const verificationURL = auth + '/email-verification?auth_page=fixture'
  const passwordURL = auth + '/log-in/password?auth_page=fixture'
  let polls = 0, selections = 0
  const b = browser(t, {
    kind: 'totp', url: verificationURL, text: 'Check your inbox for the code',
    onTabPoll: ({ main }) => {
      if (++polls !== 10) return
      main.append('a', { innerText: 'Continue with password', href: passwordURL }).onClick = () => {
        selections++
        b.navigate({ kind: 'password', url: passwordURL, text: email, next: {
          kind: 'totp', url: auth + '/mfa/totp', text: 'Enter the code from your authenticator app', next: verified,
        } })
      }
    },
  })
  const outcome = await b.run({ email, password }, async () => {
    assert.equal(b.page.url, auth + '/mfa/totp')
    return { value: '046128', expires: Date.now() + 30000 }
  })
  assert.equal(outcome.status, 'success')
  assert.equal(selections, 1)
  assert.deepEqual(b.clicks.map(click => click.value), [password, '046128'])
  assert.ok(!b.calls.some(call => call.url === verificationURL && call.value !== undefined))
})

test('an inbox code page without a password control switches to password login after waiting', async t => {
  const b = browser(t, {
    kind: 'totp',
    url: auth + '/email-verification?auth_page=fixture',
    text: 'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nCode\nOR',
  })
  assert.equal((await b.run()).status, 'success')
  assert.ok(b.urls.some(url => url.startsWith(auth + '/log-in/password')))
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
  assert.ok(!b.calls.some(call => call.url.includes('/email-verification') && call.value !== undefined))
})

test('the password option can bypass an empty email-code form through its own native control', async t => {
  const verificationURL = auth + '/email-verification?auth_page=fixture'
  const b = browser(t, {})
  for (const control of [
    { type: 'button', innerText: 'Continue\nwith password' },
    { type: 'submit', name: 'intent', value: 'password', 'aria-label': 'Continue with password', formNoValidate: true },
    { type: 'submit', innerText: 'Continue with password' },
  ]) {
    const { form, field } = b.navigate({ kind: 'totp', url: verificationURL, text: 'Check your inbox for the code' })
    field.required = true
    form.checkValidity = () => false
    let selections = 0
    form.append('button', control).onClick = () => {
      selections++
      assert.equal(field.value, '')
      b.navigate({ kind: 'password', text: email, next: verified })
    }
    assert.equal((await b.run()).verdict, 'success')
    assert.equal(selections, 1)
  }
  assert.deepEqual(b.clicks.map(click => click.kind), ['password', 'password', 'password'])
  assert.ok(!b.calls.some(call => call.url === verificationURL && call.value !== undefined))
})

test('chatgpt.com inbox popup chooses Continue with password then submits the password', async t => {
  const inboxCopy = 'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nCode\nOR'
  const b = browser(t, { url: 'https://chatgpt.com/' })
  b.page.main.append('div', { role: 'dialog', hidden: true, innerText: 'Clear current chat? Sign up or log in to save chats.' })
  const dialog = b.page.main.append('div', { role: 'dialog', innerText: inboxCopy })
  const form = dialog.append('form', { action: 'https://chatgpt.com/', method: 'post' })
  const field = form.append('input', { type: 'text', name: 'code', autocomplete: 'one-time-code' })
  field.required = true
  form.checkValidity = () => false
  form.append('button', { type: 'submit', innerText: 'Continue' })
  let selected = 0
  form.append('button', { type: 'submit', innerText: 'Continue with password' }).onClick = () => {
    selected++
    assert.equal(field.value, '')
    b.navigate({ kind: 'password', text: email, next: verified })
  }
  assert.equal((await b.run()).status, 'success')
  assert.equal(selected, 1)
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
  assert.ok(!b.calls.some(call => call.url === 'https://chatgpt.com/' && call.value !== undefined))
})

test('chatgpt.com inbox popup without a password control opens the password login page', async t => {
  const b = browser(t, { url: 'https://chatgpt.com/' })
  const dialog = b.page.main.append('div', {
    role: 'dialog',
    innerText: 'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nCode\nOR',
  })
  dialog.append('input', { type: 'text', name: 'code', autocomplete: 'one-time-code' })
  dialog.append('button', { type: 'submit', innerText: 'Continue' })
  assert.equal((await b.run()).status, 'success')
  assert.ok(b.urls.some(url => url.startsWith(auth + '/log-in/password')))
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
})

test('email verification waits for a unique password choice and leaves other controls alone', async t => {
  const b = browser(t, { kind: 'totp', url: auth + '/email-verification', text: 'Check your inbox for the code' })
  const { main, form } = b.page
  let unrelatedClicks = 0
  form.append('button', { type: 'submit', innerText: 'Resend code' }).onClick = () => { unrelatedClicks++ }
  form.append('button', { type: 'button', innerText: 'Reset password' }).onClick = () => { unrelatedClicks++ }
  for (let i = 0; i < 2; i++) {
    main.append('a', { innerText: 'Continue with password', href: auth + '/log-in/password' }).onClick = () => { unrelatedClicks++ }
  }
  assert.match((await b.run()).message, /完成邮箱或短信验证/)
  assert.equal(unrelatedClicks, 0)
  assert.deepEqual(b.clicks, [])
  assert.deepEqual(b.edits, [])
})

test('a registration password link starts one fresh ordinary login after a rerender and slow navigation', async t => {
  const verificationURL = auth + '/email-verification?auth_page=fixture'
  const signupURL = auth + '/create-account/password?auth_page=fixture'
  let signupClicks = 0, restarts = 0, replaced = false
  const addLink = main => {
    main.append('a', { innerText: 'Continue with password', href: signupURL }).onClick = () => { signupClicks++ }
  }
  const b = browser(t, {
    kind: 'email', url: auth + '/log-in-or-create-account',
    next: {
      kind: 'totp', url: verificationURL, text: 'Check your email', loseSubmit: true,
      onTabPoll({ main }) { if (!main.querySelector('a')) addLink(main) },
      onInject(outcome, request) {
        if (outcome !== 'restartLogin' || request.stage || replaced) return
        const { main } = b.page
        replaced = true
        main.children = main.children.filter(child => child.tag !== 'a')
        addLink(main)
      },
    },
    restartLogin() {
      restarts++
      b.page.pendingUrl = loginEntry
      let polls = 0
      b.page.onTabPoll = () => {
        if (++polls < 7) return
        b.navigate({ kind: 'email', url: loginEntry, next: { kind: 'password', text: email, next: verified } })
      }
    },
  })
  const sendMessage = globalThis.chrome.runtime.sendMessage
  globalThis.chrome.runtime.sendMessage = async message => {
    if (message.stage !== 'restartLogin') return sendMessage(message)
  }
  const outcome = await b.run()
  assert.equal(outcome.verdict, 'success', outcome.message)
  assert.ok(replaced)
  assert.equal(restarts, 1)
  assert.equal(signupClicks, 0)
  assert.deepEqual(b.clicks.map(click => click.value), [email, email, password])
  assert.ok(!b.calls.some(call => call.url === verificationURL && call.value !== undefined))
})

test('a registration verification page stops before restarting or requesting a code', async t => {
  const verificationURL = auth + '/email-verification?auth_page=fixture'
  const copy = `Enter the verification code we just sent to ${email} to create your account`
  let restarts = 0, codeRequests = 0
  const b = browser(t, {
    kind: 'totp', url: verificationURL, text: copy,
    restartLogin() {
      restarts++
      b.navigate({ kind: 'totp', url: verificationURL, text: copy })
    },
  })
  const outcome = await b.run(account, async () => { codeRequests++ })
  assert.equal(outcome.status, 'failed', outcome.message)
  assert.match(outcome.message, /未找到 ChatGPT 账号/)
  assert.equal(outcome.verdict, undefined)
  assert.equal(outcome.waitForIdentity, undefined)
  assert.equal(restarts, 0)
  assert.equal(codeRequests, 0)
  assert.deepEqual(b.clicks, [])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.urls, [verificationURL])
  assert.ok(!b.calls.some(call => call.stage))
})

test('registration verification stops after submitting the email even if a password option is visible', async t => {
  const entryURL = auth + '/log-in-or-create-account'
  const verificationURL = auth + '/email-verification?auth_page=fixture'
  const text = `Check your inbox\nEnter the verification code we just sent to\n${email.toUpperCase()}\nto create your account.`
  let passwordOptions = 0
  const b = browser(t, {
    kind: 'email', url: entryURL, next: {
      kind: 'totp', url: verificationURL, text,
      onTabPoll({ form }) {
        if (form.querySelector('[name="intent"]')) return
        form.append('button', { innerText: 'Continue with password', name: 'intent', value: 'password' }).onClick = () => { passwordOptions++ }
      },
    },
  })

  const outcome = await b.run()
  assert.equal(outcome.status, 'failed', outcome.message)
  assert.match(outcome.message, /未找到 ChatGPT 账号/)
  assert.equal(passwordOptions, 0)
  assert.deepEqual(b.urls, [entryURL, verificationURL])
  assert.deepEqual(b.clicks.map(click => click.value), [email])
  assert.ok(!b.calls.some(call => call.url === verificationURL && call.stage))
})

test('the ChatGPT registration verification dialog stops before clicking any control', async t => {
  const home = 'https://chatgpt.com/'
  const b = browser(t, { url: home })
  const dialog = b.page.main.append('div', {
    role: 'dialog',
    innerText: `Check your inbox\nEnter the verification code we just sent to ${email} to create your account`,
  })
  const form = dialog.append('form', { action: home, method: 'post' })
  const code = form.append('input', { type: 'text', name: 'code', autocomplete: 'one-time-code' })
  let clicks = 0
  for (const innerText of ['Continue', 'Continue with password']) {
    form.append('button', { type: 'submit', innerText }).onClick = () => { clicks++ }
  }
  const outcome = await b.run()
  assert.equal(outcome.status, 'failed', outcome.message)
  assert.match(outcome.message, /未找到 ChatGPT 账号/)
  assert.equal(code.value, '')
  assert.equal(clicks, 0)
  assert.deepEqual(b.urls, [home])
  assert.ok(!b.calls.some(call => call.stage))
})

test('registration verification addressed to another email preserves the selected account', async t => {
  const url = auth + '/email-verification'
  const b = browser(t, {
    kind: 'totp', url, text: 'Enter the verification code we just sent to other@example.test to create your account',
  })
  assert.equal((await b.run()).status, 'mismatch')
  assert.deepEqual(b.clicks, [])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.urls, [url])
})

test('a repeated registration password link keeps the verification page and prompts for manual login', async t => {
  const verificationURL = auth + '/email-verification?auth_page=fixture'
  let signupClicks = 0, restarts = 0
  const verification = { kind: 'totp', url: verificationURL, text: 'Check your email', onTabPoll({ main }) {
    if (main.querySelector('a')) return
    main.append('a', { innerText: 'Continue with password', href: auth + '/create-account/password?auth_page=fixture' }).onClick = () => { signupClicks++ }
  } }
  const b = browser(t, { ...verification, restartLogin() {
    restarts++
    b.navigate({ kind: 'email', url: loginEntry, next: verification })
  } })

  const outcome = await b.run()
  assert.equal(outcome.status, 'manual')
  assert.match(outcome.message, /注册密码入口/)
  assert.equal(restarts, 1)
  assert.equal(signupClicks, 0)
  assert.equal(b.page.url, verificationURL)
  assert.deepEqual(b.clicks.map(click => click.value), [email])

  b.navigate({ kind: 'password', url: auth + '/create-account/password', text: email })
  assert.match((await b.run()).message, /注册页面/)
  assert.deepEqual(b.clicks.map(click => click.value), [email])
})

test('a password timeout retry can choose the password option in a restored verification document', async t => {
  const b = browser(t, { kind: 'totp', url: auth + '/email-verification', text: 'Check your inbox for the code' })
  const verification = b.page
  let choices = 0, retries = 0
  verification.main.append('a', { innerText: 'Continue with password', href: auth + '/log-in/password' }).onClick = () => {
    if (++choices > 1) {
      b.navigate({ kind: 'password', text: email, next: verified })
      return
    }
    const error = b.navigate({ url: auth + '/log-in/password', text: 'Oops, an error occurred!\nOperation timed out' })
    error.main.append('button', { innerText: 'Try again' }).onClick = () => {
      retries++
      b.restore(verification)
    }
  }

  assert.equal((await b.run()).verdict, 'success')
  assert.equal(choices, 2)
  assert.equal(retries, 1)
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
})

test('email verification after submitting a password stays manual even if the password link is present', async t => {
  const b = browser(t, { kind: 'password', text: email, next: {
    kind: 'totp', url: auth + '/email-verification?auth_page=fixture', text: 'Check your inbox for the code',
    onTabPoll: ({ main }) => {
      if (main.querySelector('a')) return
      main.append('a', { innerText: 'Continue with password', href: auth + '/log-in/password' }).onClick = () => {
        assert.fail('restarted password login after submission')
      }
    },
  } })
  const outcome = await b.run({ ...account, attempt: 'a'.repeat(32) })
  assert.match(outcome.message, /完成邮箱或短信验证/)
  assert.equal(outcome.waitForIdentity, true)
  assert.equal(outcome.verdict, undefined)
  assert.deepEqual(b.clicks.map(click => click.kind), ['password'])
})

function assertLoginSubmissions(b) {
  assert.deepEqual(b.clicks.map(c => c.kind), ['email', 'password', 'totp'])
  assert.equal(b.clicks[0].value, email)
  assert.equal(b.clicks[1].value, password)
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(b.clicks[2].at / 30000)))
  const digest = createHmac('sha1', '12345678901234567890').update(counter).digest()
  const expected = ((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1000000).toString().padStart(6, '0')
  assert.equal(b.clicks[2].value, expected)
}

test('one normal email, password and authenticator submission, then verify the visible settings email', async t => {
  const b = browser(t, { kind: 'email', url: auth + '/log-in-or-create-account', next: {
    kind: 'password', text: email, next: { kind: 'totp', url: auth + '/mfa/totp', text: 'Enter the code from your authenticator app', next: verified },
  } })
  const outcome = await b.run()
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.verdict, 'totp_verified')
  assertLoginSubmissions(b)
  assert.equal(b.urls.at(-1), 'https://chatgpt.com/')
})

test('a verified account does not prove the stored authenticator after a supplied code or an uncertain submission', async t => {
  const challenge = { kind: 'totp', url: auth + '/mfa/totp', text: email, next: verified }
  const b = browser(t, challenge)
  const suppliedCode = async () => ({ value: '016432', expires: Date.now() + 30000 })
  assert.equal((await b.run(account, suppliedCode)).verdict, 'success')
  assert.deepEqual(b.clicks.map(click => click.kind), ['totp'])

  b.navigate({ ...challenge, onField(page) {
    if (page.field.value.length !== 6) return
    page.field.isConnected = false
    b.navigate(verified)
  } })
  const inferred = await b.run()
  assert.equal(inferred.status, 'success')
  assert.equal(inferred.verdict, 'success')
  assert.deepEqual(b.clicks.map(click => click.kind), ['totp'])

  b.navigate({ ...challenge, next: { kind: 'settings', text: 'Email\nother@example.test' } })
  const mismatch = await b.run()
  assert.equal(mismatch.status, 'mismatch')
  assert.equal(mismatch.verdict, undefined)
  assert.deepEqual(b.clicks.map(click => click.kind), ['totp', 'totp'])
})

test('an actual authenticator submit receipt survives the submit script losing its reply', async t => {
  const b = browser(t, { kind: 'totp', url: auth + '/mfa/totp', text: email, next: verified, loseSubmit: true })
  const page = b.page
  const button = page.form.querySelector('button')
  const submit = button.onClick
  button.onClick = () => {
    page.callbacks.submit({ target: page.form })
    submit()
  }
  const outcome = await b.run()
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.verdict, 'totp_verified')
  assert.deepEqual(b.clicks.map(click => click.kind), ['totp'])
})

function helpLink(page, innerText, href, onClick) {
  const body = page.world.document.body
  const header = body.querySelector('header') || body.append('header')
  return header.append('a', { innerText, href, onClick })
}

async function runHelp(b, selected = account) {
  const outcome = await b.run(selected, undefined, { helpWindowId: 1 })
  assert.equal(outcome.verdict, undefined)
  assert.ok(!b.calls.some(call => call.url.startsWith('https://help.openai.com/') && (call.hasEmail || call.value)))
  return outcome
}

test('the Help Center keeps an existing login without clicking or submitting anything', async t => {
  const b = browser(t, { url: helpCollection })
  let clicks = 0
  helpLink(b.page, 'Logout', helpLogout, () => clicks++)
  const outcome = await runHelp(b, null)
  assert.equal(outcome.status, 'success')
  assert.match(outcome.message, /帮助中心/)
  assert.equal(clicks, 0)
  assert.deepEqual(b.urls, [helpCollection])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('the Help Center waits for its account menu and ignores language and navigation menus', async t => {
  const b = browser(t, { url: helpCollection + '/?source=bookmark#topics' })
  const header = b.page.world.document.body.append('header')
  header.append('button', { 'aria-haspopup': 'listbox', 'aria-labelledby': 'language-picker-label' })
  const menu = header.append('button', {
    'aria-haspopup': 'menu', 'aria-label': 'Navigation', 'data-uniform': true,
    'data-hc-item': JSON.stringify({ artifact_type: 'navigation', placement: 'header' }),
  })
  let polls = 0
  b.page.onTabPoll = () => {
    if (++polls === 3) menu['data-hc-item'] = JSON.stringify({ artifact_type: 'account_menu', placement: 'header' })
  }
  assert.equal((await runHelp(b, null)).status, 'success')
  assert.equal(polls, 3)
})

test('the Help Center stops before Login without an account or after cancellation', async t => {
  const b = browser(t, { url: helpCollection })
  let clicks = 0
  helpLink(b.page, 'Login', helpLogin, () => clicks++)
  assert.equal((await runHelp(b, null)).status, 'loginRequired')
  b.page.onInject = stage => { if (stage === 'helpLogin') b.controller.abort() }
  assert.match((await runHelp(b)).message, /停止/)
  assert.equal(clicks, 0)
})

test('the Help Center waits for the header and can return signed in without an account form', async t => {
  const b = browser(t, { url: helpCollection })
  let polls = 0, starts = 0
  b.page.onTabPoll = page => {
    if (++polls !== 3) return
    helpLink(page, 'Login', helpLogin, () => {
      starts++
      helpLink(b.navigate({ url: helpCollection }), 'Logout', helpLogout)
    })
  }
  assert.equal((await runHelp(b)).status, 'success')
  assert.equal(starts, 1)
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('the Help Center rechecks the page without repeating Login when navigation loses the script response', async t => {
  for (const signedIn of [true, false]) {
    await t.test(signedIn ? 'signed in' : 'still signed out', async t => {
      const b = browser(t, { url: helpCollection, loseSubmit: true })
      const clicked = []
      helpLink(b.page, 'Login', helpLogin, () => {
        clicked.push('Login')
        const returned = b.navigate({ url: helpCollection })
        if (signedIn) helpLink(returned, 'Logout', helpLogout, () => clicked.push('Logout'))
        else helpLink(returned, 'Login', helpLogin, () => clicked.push('Login'))
      })
      const outcome = await runHelp(b)
      assert.equal(outcome.status, signedIn ? 'success' : 'manual')
      assert.deepEqual(clicked, ['Login'])
      assert.deepEqual(b.urls, [helpCollection, helpCollection])
      assert.deepEqual(b.edits, [])
    })
  }
})

test('replacing the Help Center before its Login click cannot authorize a password form', async t => {
  const b = browser(t, { url: helpCollection })
  let starts = 0
  helpLink(b.page, 'Login', helpLogin, () => starts++)
  b.page.onInject = step => {
    if (step === 'helpLogin') b.navigate({ kind: 'password', text: email })
  }
  assert.equal((await runHelp(b)).status, 'manual')
  assert.deepEqual(b.urls, [helpCollection, auth + '/log-in/password'])
  assert.equal(starts, 0)
  assert.ok(!b.calls.some(call => call.hasEmail || call.value))
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('a Help Center redirect stuck on OAuth still stops after about 15 seconds', async t => {
  const b = browser(t, { url: helpCollection })
  let redirectStart
  helpLink(b.page, 'Login', helpLogin, () => {
    b.navigate({ url: authorize, onTabPoll: () => { redirectStart ??= Date.now() } })
  })
  assert.equal((await runHelp(b)).status, 'manual')
  const elapsed = Date.now() - redirectStart
  assert.ok(elapsed >= 15_000 && elapsed <= 16_000)
  assert.deepEqual(b.urls, [helpCollection, authorize])
  assert.deepEqual(b.edits, [])
})

test('the Help Center can finish loading after the OAuth redirect deadline', async t => {
  const callback = 'https://help.openai.com/auth/login-success'
  for (const destination of [callback, helpCollection]) {
    await t.test(destination === callback ? 'slow callback' : 'slow collection header', async t => {
      const b = browser(t, { url: helpCollection })
      const start = Date.now()
      let starts = 0
      // Leave OAuth within 15s. Help takes another 10s to show its signed-in header.
      const showHeader = page => {
        if (Date.now() - start < 20_000) return
        page.onTabPoll = undefined
        const collection = destination === callback ? b.navigate({ url: helpCollection }) : page
        helpLink(collection, 'Logout', helpLogout)
      }
      helpLink(b.page, 'Login', helpLogin, () => {
        starts++
        b.navigate({ url: authorize, onTabPoll: () => {
          if (Date.now() - start >= 10_000) b.navigate({ url: destination, onTabPoll: showHeader })
        } })
      })
      assert.equal((await runHelp(b)).status, 'success')
      assert.ok(Date.now() - start >= 20_000)
      assert.equal(starts, 1)
      assert.equal(b.page.url, helpCollection)
      assert.deepEqual(b.edits, [])
    })
  }
})

test('the Help Center uses its click receipt to finish email, password and authenticator after a lost script response', async t => {
  const b = browser(t, { url: helpCollection, loseSubmit: true })
  let starts = 0, logoutClicks = 0
  const returned = { url: helpCollection, onTabPoll: page => {
    page.onTabPoll = undefined
    helpLink(page, 'Logout', helpLogout, () => logoutClicks++)
  } }
  helpLink(b.page, 'Login', helpLogin, () => {
    starts++
    b.navigate({ kind: 'email', url: auth + '/log-in-or-create-account', next: {
      kind: 'password', text: email, next: {
        kind: 'totp', url: auth + '/mfa/totp', text: 'Enter the code from your authenticator app', next: returned,
      },
    } })
  })
  const outcome = await runHelp(b)
  assert.equal(outcome.status, 'success')
  assert.match(outcome.message, /帮助中心/)
  assert.equal(starts, 1)
  assert.equal(logoutClicks, 0)
  assertLoginSubmissions(b)
  assert.deepEqual(b.urls, [helpCollection, auth + '/log-in-or-create-account', auth + '/log-in/password', auth + '/mfa/totp', helpCollection])
})

test('the Help Center requires its own visible login or logout control in the original window', async t => {
  for (const [name, page, link] of [
    ['missing controls', { text: 'Login or Logout' }],
    ['article link', {}, 'article'],
    ['foreign login link', {}, 'https://help.openai.com.example.test/auth/login'],
    ['external return address', {}, 'https://help.openai.com/auth/login?redirectTo=https%3A%2F%2Fexample.test'],
    ['nested external return', {}, helpLogin.replace('%252Fen', 'https%253A%252F%252Fexample.test%252Fen')],
    ['wrong collection', { url: helpCollection.replace('3742473', '123') }, helpLogin],
    ['other host', { url: helpCollection.replace('openai.com', 'openai.com.example.test') }, helpLogin],
    ['password page before clicking Login', { kind: 'password', url: auth + '/log-in/password', text: email }],
    ['moved tab', { windowId: 2 }, helpLogin],
    ['private window', { incognito: true }, helpLogin],
  ]) {
    await t.test(name, async t => {
      const b = browser(t, { url: helpCollection, ...page })
      let starts = 0
      if (link === 'article') b.page.main.append('a', { innerText: 'Login', href: helpLogin, onClick: () => starts++ })
      else if (link) helpLink(b.page, 'Login', link, () => starts++)
      assert.equal((await runHelp(b)).status, 'manual')
      assert.equal(starts, 0)
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
    })
  }
})

test('the Help Center never retries Login or fills credentials after a challenge or an unexpected redirect', async t => {
  for (const [name, destination, message, status = 'manual'] of [
    ['navigation stalled'],
    ['returned signed out', { url: helpCollection }],
    ['lookalike password page', { url: 'https://auth.openai.com.example.test/log-in/password', kind: 'password', text: email }],
    ['foreign OAuth callback', { url: authorize + '&redirect_uri=https%3A%2F%2Fexample.test%2Fcallback' }, /身份验证/],
    ['registration verification', { kind: 'totp', url: auth + '/email-verification', text: `Enter the verification code we just sent to ${email} to create your account` }, /未找到 ChatGPT 账号/, 'failed'],
    ['human challenge', { kind: 'password', text: email, iframe: 'https://challenges.cloudflare.com/turnstile/test' }],
    ['unrelated ChatGPT settings', { ...verified, url: settings }],
  ]) {
    await t.test(name, async t => {
      let starts = 0, restarts = 0
      const b = browser(t, { url: helpCollection, restartLogin: () => restarts++ })
      helpLink(b.page, 'Login', helpLogin, () => {
        if (++starts > 1 || !destination) return
        const page = b.navigate(destination)
        if (page.url === helpCollection) helpLink(page, 'Login', helpLogin, () => starts++)
      })
      const outcome = await runHelp(b)
      assert.equal(outcome.status, status)
      if (message) assert.match(outcome.message, message)
      assert.equal(starts, 1)
      assert.equal(restarts, 0)
      assert.deepEqual(b.edits, [])
      assert.deepEqual(b.clicks, [])
    })
  }
})

test('a combined password form uses the selected email, while an existing other session is retained', async t => {
  const b = browser(t, { kind: 'password', combined: true, next: verified })
  assert.equal((await b.run()).status, 'success')
  assert.equal(b.clicks[0].account, email)
  b.navigate({ ...verified, text: '邮箱\nother@example.test' })
  assert.equal((await b.run()).status, 'mismatch')
  assert.equal(b.urls.at(-1), settings)
})

test('the Welcome back chooser clicks the matching saved account and skips Create account', async t => {
  const selectedEmail = 'jacobyestill564@outlook.com'
  const b = browser(t, {
    url: 'https://chatgpt.com/',
    accountSettings: () => ({ kind: 'settings', text: 'Email\n' + selectedEmail }),
  })
  const dialog = b.page.main.append('div', { role: 'dialog' })
  dialog.append('h1', { innerText: 'Welcome back' })
  dialog.append('h2', { innerText: 'Choose an account to continue.' })
  let selected = 0
  dialog.append('button', { innerText: 'Sjfs Pqoedin\nJacobyEstill564@outlook.com' }).onClick = () => {
    selected++
    const home = b.navigate({ url: 'https://chatgpt.com/' })
    home.main.append('button', { 'data-testid': 'profile-button', innerText: 'S' })
  }
  dialog.append('p', { innerText: 'OR' })
  dialog.append('button', { innerText: 'Log in to another account' }).onClick = () => {
    assert.fail('used another account while the saved mailbox was listed')
  }
  dialog.append('a', { innerText: 'Create account', href: 'https://auth.openai.com/create-account' }).onClick = () => {
    assert.fail('opened create account')
  }
  assert.equal((await b.run({ email: selectedEmail, password })).status, 'success')
  assert.equal(selected, 1)
  assert.deepEqual(b.urls, ['https://chatgpt.com/', 'https://chatgpt.com/', settings, 'https://chatgpt.com/'])
  assert.deepEqual(b.edits, [])
})

test('OpenAI choose-an-account clicks the matching session card', async t => {
  const selectedEmail = 'jacobyestill564@outlook.com'
  const b = browser(t, {
    url: auth + '/choose-an-account',
    accountSettings: () => ({ kind: 'settings', text: 'Email\n' + selectedEmail }),
  })
  const card = b.page.main.append('li').append('button', { name: 'session_id' })
  card.append('span', { innerText: 'Sjfs Pqoedin' })
  card.append('span', { innerText: 'JacobyEstill564@outlook.com' })
  card.onClick = () => {
    const home = b.navigate({ url: 'https://chatgpt.com/' })
    home.main.append('button', { 'data-testid': 'profile-button', innerText: 'S' })
  }
  b.page.main.append('button', { innerText: 'Log in to another account' }).onClick = () => {
    assert.fail('used another account while the saved mailbox was listed')
  }
  assert.equal((await b.run({ email: selectedEmail, password })).status, 'success')
  assert.deepEqual(b.urls, [auth + '/choose-an-account', 'https://chatgpt.com/', settings, 'https://chatgpt.com/'])
})

test('two identical saved accounts on the Welcome back chooser stay manual', async t => {
  const b = browser(t, { url: 'https://chatgpt.com/' })
  const dialog = b.page.main.append('div', { role: 'dialog', innerText: 'Welcome back\nChoose an account to continue.' })
  dialog.append('button', { innerText: 'First\n' + email }).onClick = () => assert.fail('picked an ambiguous account')
  dialog.append('button', { innerText: 'Second\n' + email }).onClick = () => assert.fail('picked an ambiguous account')
  dialog.append('button', { innerText: 'Log in to another account' }).onClick = () => assert.fail('used another account for an ambiguous chooser')
  const outcome = await b.run()
  assert.equal(outcome.status, 'manual')
  assert.match(outcome.message, /未能确认登录表单或当前账号/)
  assert.deepEqual(b.clicks, [])
})

test('a standalone ChatGPT Log in button works without any saved account choices', async t => {
  const home = 'https://chatgpt.com/'
  for (const spec of [{ url: home, heading: 'Welcome back' }, { url: loginEntry }]) {
    await t.test(spec.url, async t => {
      const b = browser(t, spec)
      const clicked = []
      if (spec.url === home) {
        b.page.main.append('button', { 'aria-label': 'Show sidebar', onClick: () => clicked.push('Show sidebar') })
      }
      b.page.main.append('button', { innerText: 'Sign up', onClick: () => clicked.push('Sign up') })
      b.page.main.append('button', { 'data-testid': 'login-button', innerText: 'Log in', onClick: () => {
        clicked.push('Log in')
        b.navigate(verified)
      } })
      assert.equal((await b.run()).status, 'success')
      assert.deepEqual(clicked, ['Log in'])
      assert.deepEqual(b.urls, [spec.url, settings, home])
    })
  }
})

test('a different saved account prevents a generic Log in click on the Welcome back chooser', async t => {
  const b = browser(t, { url: 'https://chatgpt.com/', heading: 'Welcome back' })
  const clicked = []
  b.page.main.append('button', { name: 'session_id', innerText: 'Other\nother@example.test', onClick: () => clicked.push('Other') })
  b.page.main.append('button', { 'data-testid': 'login-button', innerText: 'Log in', onClick: () => clicked.push('Log in') })
  assert.equal((await b.run()).status, 'manual')
  assert.deepEqual(clicked, [])
})

test('the guest homepage waits for a visible sign-in control, then the returning-account chooser and email form', async t => {
  const b = browser(t, { url: 'https://chatgpt.com/' })
  let waits = 0, homeClicks = 0, chooserClicks = 0
  b.page.main.append('button', { innerText: 'Log in', hidden: true }).onClick = () => assert.fail('hidden login')
  b.page.main.append('button', { innerText: 'Sign up' }).onClick = () => assert.fail('registration')
  b.page.onInject = outcome => {
    if (outcome !== 'waiting' || ++waits !== 3) return
    b.page.main.append('button', { innerText: '登录' }).onClick = () => {
      homeClicks++
      const dialog = b.page.main.append('section', { role: 'dialog', innerText: 'Log in or sign up' })
      dialog.append('button', { innerText: 'other@example.test' }).onClick = () => assert.fail('unselected existing account')
      dialog.append('button', { innerText: 'Log in to another account' }).onClick = () => {
        chooserClicks++
        b.navigate({ kind: 'email', url: auth + '/log-in-or-create-account', next: {
          kind: 'password', text: email, next: verified,
        } })
      }
    }
    b.page.main.append('button', { innerText: 'Log in' }).onClick = () => assert.fail('second login')
  }
  assert.equal((await b.run()).status, 'success')
  assert.equal(homeClicks, 1)
  assert.equal(chooserClicks, 1)
  assert.deepEqual(b.clicks.map(item => item.kind), ['email', 'password'])
  assert.deepEqual(b.urls, ['https://chatgpt.com/', auth + '/log-in-or-create-account', auth + '/log-in/password', settings, 'https://chatgpt.com/'])
})

test('background input inserts one character at a time with Unicode, whitespace and variable bounded pauses', async t => {
  const samples = [0, 0.49, 0.999]
  let index = 0
  t.mock.method(Math, 'random', () => samples[index++ % samples.length])
  const selected = { ...account, password: ' päss🌿 word ' }
  const inactive = { hidden: true, background: true, tabActive: false }
  const b = browser(t, { kind: 'email', ...inactive, next: { kind: 'password', ...inactive, text: email, next: {
    kind: 'totp', ...inactive, url: auth + '/mfa/totp', text: 'Authenticator app', next: { ...verified, ...inactive },
  } } })
  assert.equal((await b.run(selected)).status, 'success')
  assert.equal(b.urls.at(-1), 'https://chatgpt.com/')
  assert.ok(b.calls.every(call => !call.foreground))
  assert.deepEqual(b.clicks.map(item => item.kind), ['email', 'password', 'totp'])
  for (const { kind, value, at } of b.clicks) {
    const entries = b.edits.filter(edit => edit.kind === kind)
    assert.deepEqual(entries.map(edit => edit.data), [...value])
    assert.deepEqual(entries.map(edit => edit.value), [...value].map((_, i, chars) => chars.slice(0, i + 1).join('')))
    assert.ok(entries.every(edit => edit.inputType === 'insertText' && edit.focused))
    const intervals = entries.slice(1).map((edit, i) => edit.at - entries[i].at)
    const [minimum, maximum] = kind === 'totp' ? [15, 25] : [6, 12]
    assert.ok(intervals.every(n => n >= minimum && n <= maximum))
    assert.ok(new Set(intervals).size > 1)
    assert.ok(at - entries.at(-1).at >= 180 && at - entries.at(-1).at <= 240)
  }
  assert.ok(b.delays.every(ms => ms === 400), 'the background picker must never time a character or pre-submit pause')
  assert.ok(b.workerDelays.some(ms => ms <= 25) && b.workerDelays.some(ms => ms >= 180))
})

test('an expiring authenticator code is refreshed while other windows have focus', async t => {
  const b = browser(t, { kind: 'totp', text: email + '\nAuthenticator app', next: verified })
  let requests = 0
  const code = async () => {
    requests++
    if (requests === 1) {
      b.page.world.document.hasFocus = () => false
      return { value: '042831', expires: Date.now() + 6000 }
    }
    assert.equal(b.page.field.value, '')
    return { value: '639271', expires: Date.now() + 30000 }
  }
  assert.equal((await b.run(account, code)).status, 'success')
  assert.equal(requests, 2)
  assert.ok(b.calls.filter(call => call.value !== undefined).every(call => !call.foreground && call.value === '639271'))
  assert.deepEqual(b.clicks.map(item => item.value), ['639271'])
  assert.equal(b.edits.map(item => item.data).join(''), '639271')
})

test('an asynchronous authenticator code is checked against the current background page before use', async t => {
  const b = browser(t, {})
  for (const [change, expectedStatus, expectedMessage] of [
    [page => {
      page.field.value = 'entered by the user'
      page.callbacks.input({ isTrusted: true })
    }, 'manual', /停止/],
    [page => { page.main.innerText = 'other@example.test\nAuthenticator app' }, 'mismatch', /不同/],
    [page => { page.main.append('iframe', { src: 'https://challenges.cloudflare.com/turnstile/test' }) }, 'manual', /人机验证/],
    [page => { page.world.window.top = {} }, 'manual', /身份验证/],
    [() => { b.navigate({ kind: 'totp', url: 'https://other.example.test/login', text: email }) }, 'manual', /身份验证/],
  ]) {
    const page = b.navigate({ kind: 'totp', text: email + '\nAuthenticator app', hidden: true, background: true, next: verified })
    const result = await b.run(account, async () => {
      change(page)
      return { value: '042831', expires: Date.now() + 30000 }
    })
    assert.equal(result.status, expectedStatus)
    assert.match(result.message, expectedMessage)
    assert.equal(result.verdict, undefined)
    if (page.field.value) assert.equal(page.field.value, 'entered by the user')
  }
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
  assert.ok(!b.calls.some(call => call.value !== undefined))
})

test('switching tabs while a password is being typed lets the same document finish in the background', async t => {
  const b = browser(t, { kind: 'password', text: email, next: verified, onInputWait: page => {
    page.tabActive = false
    page.world.document.hasFocus = () => false
    page.world.document.visibilityState = 'hidden'
  } })
  assert.equal((await b.run()).status, 'success')
  const actions = b.calls.filter(call => call.stage === 'password')
  assert.equal(actions[0].foreground, true)
  assert.ok(actions.slice(1).every(call => !call.foreground))
  assert.deepEqual(b.clicks.map(item => item.value), [password])
})

test('leaving the pinned document stops its edit even while the worker wait is pending', async t => {
  const b = browser(t, { kind: 'password', text: email, hidden: true, onInputWait: page => {
    page.callbacks.pagehide()
    return false
  } })
  const result = await b.run()
  assert.equal(result.status, 'manual')
  assert.match(result.message, /停止/)
  assert.equal(result.verdict, undefined)
  assert.equal(b.edits.length, 1)
  assert.deepEqual(b.clicks, [])
})

test('a worker that never replies to the first email wait keeps login bounded', async t => {
  for (const [name, navigateDuringWait] of [['same document continues', false], ['replaced document stays untouched', true]]) {
    await t.test(name, async t => {
      const emailPage = { kind: 'email', url: auth + '/log-in-or-create-account', hidden: true, background: true }
      let waits = 0, firstTimeout
      const b = browser(t, { ...emailPage, onInputWait: () => ++waits !== 1, next: {
        kind: 'password', hidden: true, background: true, text: email, next: verified,
      } })
      t.mock.method(AbortSignal, 'timeout', milliseconds => {
        const expiry = new AbortController()
        if (firstTimeout === undefined) {
          firstTimeout = milliseconds
          setImmediate(() => {
            if (navigateDuringWait) b.navigate(emailPage)
            expiry.abort(new DOMException('The wait timed out', 'TimeoutError'))
          })
        }
        return expiry.signal
      })

      const outcome = await b.run()
      assert.ok(firstTimeout > b.workerDelays[0] && firstTimeout < 1000)
      if (navigateDuringWait) {
        assert.equal(outcome.status, 'manual')
        assert.match(outcome.message, /停止/)
        assert.deepEqual(b.edits.map(edit => edit.value), [email[0]])
        assert.equal(b.page.field.value, '')
        assert.deepEqual(b.clicks, [])
      } else {
        assert.equal(outcome.status, 'success', outcome.message)
        assert.ok(waits > 1, 'a single timeout must not disable the input worker for the rest of the login')
        assert.ok(b.delays.every(ms => ms === 400))
        assert.deepEqual(b.clicks.map(click => click.value), [email, password])
        assert.deepEqual(b.edits.filter(edit => edit.kind === 'email').map(edit => edit.data), [...email])
      }
    })
  }
})

test('a missing worker never puts each character on a throttled background timer', async t => {
  for (const persistent of [false, true]) {
    await t.test(persistent ? 'offline for both fields' : 'recovers on the next character', async t => {
      const b = browser(t, { kind: 'email', hidden: true, background: true, next: { kind: 'password', text: email, next: verified } })
      const sendMessage = globalThis.chrome.runtime.sendMessage
      let attempts = 0
      globalThis.chrome.runtime.sendMessage = message => {
        if (message.type === 'keypouch-login-delay' && (++attempts === 1 || persistent)) return Promise.resolve(undefined)
        return sendMessage(message)
      }
      assert.equal((await b.run()).status, 'success')
      assert.deepEqual(b.clicks.map(click => click.value), [email, password])
      assert.deepEqual(b.edits.map(edit => edit.data), [...email, ...password])
      assert.ok(b.delays.every(ms => ms >= 180), 'only page checks and form validation may use local timers')
      if (persistent) {
        assert.ok(attempts < email.length, 'keep failed waits bounded')
        assert.equal(b.delays.filter(ms => ms >= 180 && ms <= 240).length, 2)
      } else {
        assert.ok(b.workerDelays.some(ms => ms <= 12))
      }
    })
  }
})

test('cancelling the background picker wakes a pinned document wait without another edit', async t => {
  const b = browser(t, { kind: 'password', text: email, onInputWait: () => {
    b.controller.abort()
    return false
  } })
  assert.equal((await b.run()).status, 'manual')
  assert.equal(b.edits.length, 1)
  assert.deepEqual(b.clicks, [])
})

test('manual interaction, a human challenge or navigation during typing stops before another character', async t => {
  const b = browser(t, {})
  for (const interrupt of [
    page => page.callbacks.keydown({ isTrusted: true }),
    page => { page.world.document.title = 'Security Verification' },
    page => { page.form.action = 'https://external.example.test/' },
    () => b.navigate({ kind: 'password', text: email }),
  ]) {
    b.navigate({ kind: 'password', text: email, onField: (page, event) => {
      if (event.type === 'input') interrupt(page)
    } })
    const before = b.edits.length
    assert.equal((await b.run()).status, 'manual')
    assert.equal(b.edits.length - before, 1)
    assert.equal(b.edits.at(-1).value, password[0])
    assert.deepEqual(b.clicks, [])
  }
})

test('a signed-in homepage verifies the selected email via account settings', async t => {
  const b = browser(t, { url: 'https://chatgpt.com/' })
  b.page.main.append('button', { 'data-testid': 'profile-button', innerText: 'A' })
  b.page.main.append('button', { innerText: 'Use another account' }).onClick = () => assert.fail('must preserve the signed-in account')
  assert.equal((await b.run()).status, 'success')
  assert.deepEqual(b.urls, ['https://chatgpt.com/', settings, 'https://chatgpt.com/'])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('a signed-in homepage with a collapsed sidebar opens it to verify the existing account', async t => {
  const home = 'https://chatgpt.com/'
  const b = browser(t, { url: home })
  let sidebarClicks = 0
  const sidebar = b.page.main.append('button', { 'aria-label': 'Show sidebar' })
  const profile = b.page.main.append('button', { 'aria-label': 'Open profile menu', hidden: true })
  profile.onClick = profile.onEvent = () => assert.fail('clicked the profile menu')
  sidebar.onClick = () => {
    sidebarClicks++
    sidebar.hidden = true
    profile.hidden = false
  }
  const outcome = await b.run()
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.verdict, undefined)
  assert.equal(sidebarClicks, 1)
  assert.deepEqual(b.urls, [home, settings, home])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('a visible dialog keeps the homepage sidebar closed during account verification', async t => {
  const home = 'https://chatgpt.com/'
  const b = browser(t, { url: home })
  let sidebarClicks = 0
  b.page.main.append('button', { 'aria-label': 'Show sidebar', onClick: () => { sidebarClicks++ } })
  b.page.main.append('div', { role: 'dialog', innerText: 'Continue to ChatGPT' })
  assert.equal((await b.run()).status, 'manual')
  assert.equal(sidebarClicks, 0)
  assert.deepEqual(b.urls, [home])
})

test('six authenticator slots advance one digit per focus and wait for the site to submit', async t => {
  const b = browser(t, {})
  for (const nativeSubmit of [true, false]) {
    const page = b.navigate({ kind: 'totp', url: auth + '/mfa/totp', input: { maxLength: 1 }, text: email + '\nAuthenticator app' })
    if (!nativeSubmit) page.form.querySelector('button').hidden = true
    const slots = [page.field, ...Array.from({ length: 5 }, () => page.form.append('input', { type: 'tel', maxLength: 1 }))]
    const seen = []
    for (const node of slots) {
      node.onEvent = ev => {
        if (ev.type !== 'input') return
        assert.equal(node.focused, true)
        assert.equal(node.value, ev.data)
        seen.push(ev.data)
        if (seen.length === 6) {
          if (nativeSubmit) page.callbacks.submit({ target: page.form })
          b.navigate(verified)
        }
      }
    }
    assert.equal((await b.run({ email, password }, async () => ({ value: '016432', expires: Date.now() + 30000 }))).status, 'success')
    assert.equal(seen.join(''), '016432')
    assert.equal(b.clicks.length, 0, 'a site-initiated submit must not receive another click')
  }
})

test('an ambiguous or unrelated group of code inputs stays manual', async t => {
  const b = browser(t, {})
  for (const count of [4, 5, 7, 8]) {
    const page = b.navigate({ kind: 'totp', url: auth + '/mfa/totp', text: email, input: { maxLength: 1 } })
    for (let i = 1; i < count; i++) page.form.append('input', { type: 'text', maxLength: 1 })
    const status = (await b.run()).status
    assert.equal(status, 'manual', 'slots=' + count)
    assert.equal(b.edits.length, 0)
  }
})

test('a late password submit receipt cannot complete the authenticator step in the same document', async t => {
  const b = browser(t, { kind: 'password', text: email })
  const page = b.page
  const runtime = globalThis.chrome.runtime, deliver = runtime.sendMessage
  let lateReceipt, nativeCodeSubmits = 0, codeInputs = 0, codeRequests = 0
  runtime.sendMessage = async message => {
    if (message.type === 'keypouch-login-submitted' && message.stage === 'password') lateReceipt = message
    else return deliver(message)
  }
  page.form.querySelector('button').onClick = () => {
    page.callbacks.submit({ target: page.form })
    const challenge = auth + '/mfa-challenge/fixture'
    page.url = page.world.location.href = page.world.document.baseURI = challenge
    page.main.innerText = 'Check your authenticator app'
    page.main.children = []
    page.form = page.main.append('form', { action: challenge, method: 'post' })
    page.field = page.form.append('input', { type: 'text', name: 'code', autocomplete: 'one-time-code', maxLength: 6 })
    page.field.onEvent = event => { if (event.type === 'input') codeInputs++ }
    page.form.append('button', { type: 'submit', innerText: 'Continue' }).onClick = () => {
      nativeCodeSubmits++
      page.callbacks.submit({ target: page.form })
      b.navigate(verified)
    }
    page.onInject = (outcome, payload) => {
      if (outcome === 'ready' && payload.delay !== undefined && codeInputs === 6 && lateReceipt) {
        void deliver(lateReceipt)
        lateReceipt = undefined
      }
    }
  }
  const outcome = await b.run({ email, password }, async () => {
    codeRequests++
    return { value: '012345', expires: Date.now() + 30000 }
  })
  assert.equal(lateReceipt, undefined)
  assert.equal(codeInputs, 6)
  assert.equal(codeRequests, 1)
  assert.equal(nativeCodeSubmits, 1)
  assert.equal(outcome.status, 'success')
})

test('a native submit confirms a prefilled password even when its action response is lost', async t => {
  const b = browser(t, {
    kind: 'password', text: email, input: { value: password }, loseSubmit: true,
    next: { kind: 'totp', text: 'Check your authenticator app', next: verified },
  })
  const page = b.page, button = page.form.querySelector('button'), submit = button.onClick
  button.onClick = () => {
    page.callbacks.submit({ target: page.form })
    submit()
  }
  assert.equal((await b.run()).status, 'success')
  assert.deepEqual(b.clicks.map(click => click.kind), ['password', 'totp'])
})

test('authenticator validation while typing leaves Continue available, and real submissions are never repeated', async t => {
  const b = browser(t, {})
  const fieldIntent = JSON.stringify({ type: 'validate', payload: { name: 'code' } })
  for (const { name = '__intent__', value = fieldIntent, cancel = true, source = 'secondary', verify = false } of [
    { verify: true }, { name: 'intent', value: '{"type":"validate"}', verify: true },
    { name: 'intent', value: 'validate', verify: true }, { cancel: false },
    { value: '{"type":"validate","payload":{"name":"other"}}' }, { value: '{"type":"submit"}' },
    { value: 'unrecognized' }, { name: 'other' }, { source: 'primary' }, { source: 'implicit' },
  ]) {
    let validations = 0, codes = 0
    const before = b.clicks.length, edits = b.edits.length
    b.navigate({
      kind: 'totp', url: auth + '/mfa-challenge/fixture', text: email + '\nCheck your authenticator app', next: verified,
      input: { name: 'code', maxLength: 6 },
      onField: (page, input) => {
        if (input.type !== 'input') return
        validations++
        const primary = page.form.querySelector('button')
        const submitter = source === 'implicit' ? null : source === 'primary' ? primary
          : page.form.append('button', { type: 'submit', hidden: true, formNoValidate: true })
        if (submitter) Object.assign(submitter, { name, value })
        const event = new Event('submit', { bubbles: true, cancelable: true })
        Object.defineProperties(event, { target: { value: page.form }, submitter: { value: submitter } })
        page.callbacks.submit(event)
        if (cancel) event.preventDefault()
        if (source === 'secondary') {
          page.form.children = page.form.children.filter(node => node !== submitter)
          submitter.isConnected = false
        }
      },
    })
    const result = await b.run(account, async () => {
      codes++
      return { value: '012345', expires: Date.now() + 30000 }
    })
    assert.equal(validations, 6)
    assert.equal(codes, 1)
    assert.equal(b.edits.length - edits, 6)
    assert.equal(b.clicks.length - before, verify ? 1 : 0)
    assert.equal(result.status, verify ? 'success' : 'manual')
  }
})

test('a code with four seconds left is replaced before the first visible digit', async t => {
  const b = browser(t, { kind: 'totp', url: auth + '/mfa/totp', text: email, next: verified })
  let issued = 0
  const getCurrentCode = async () => {
    const stale = issued++ === 0
    return { value: stale ? '111111' : '028350', expires: Date.now() + (stale ? 4000 : 30000) }
  }
  assert.equal((await b.run({ email, password }, getCurrentCode)).status, 'success')
  assert.equal(issued, 2)
  assert.equal(b.edits.map(edit => edit.data).join(''), '028350')
})

test('login stops at third-party, insecure, wrong-port or opaque documents', async t => {
  const b = browser(t, {})
  for (const url of ['https://accounts.google.com/login', 'https://auth.openai.com.evil.test/', 'https://auth.openai.com:444/', 'http://auth.openai.com/', 'https://user@auth.openai.com/', 'blob:https://auth.openai.com/a']) {
    b.navigate({ kind: 'password', url, text: email })
    assert.equal((await b.run()).status, 'manual', url)
  }
  assert.deepEqual(b.calls, [])
})

test('a different current email, unsafe actions, other verifications and disabled auto-login forms never receive a secret', async t => {
  const b = browser(t, {})
  for (const [changes, status] of [
    [{ text: 'other@example.test' }, 'mismatch'],
    [{ form: { action: 'https://mail.example.test/' } }, 'manual'],
    [{ button: { formAction: 'https://mail.example.test/' } }, 'manual'],
    [{ form: { method: 'get' } }, 'manual'],
    [{ form: { target: '_blank' } }, 'manual'],
    [{ input: { autocomplete: 'new-password' } }, 'manual'],
    [{ input: { autocomplete: 'new-password webauthn' } }, 'manual'],
    [{ url: auth + '/password-reset' }, 'manual'],
    [{ text: '' }, 'manual'],
    [{ iframe: 'https://challenges.cloudflare.com/turnstile/example' }, 'manual'],
    [{ kind: 'totp', text: 'Enter the SMS code' }, 'manual'],
    [{ kind: 'totp', text: 'Enter the code' }, 'manual'],
  ]) {
    b.navigate({ kind: 'password', text: email, ...changes })
    assert.equal((await b.run()).status, status, JSON.stringify(changes))
  }
  assert.deepEqual(b.clicks, [])
  assert.ok(!b.calls.some(call => call.value))
})

test('a post-fill change to the form destination is rechecked before submit', async t => {
  const b = browser(t, { kind: 'password', text: email, onField: page => { page.form.action = 'https://mail.example.test/' } })
  assert.equal((await b.run()).status, 'manual')
  assert.deepEqual(b.clicks, [])
})

test('a same-form read-only text input explicitly labelled as email identifies the password account', async t => {
  const b = browser(t, {})
  for (const linkage of ['label', 'aria-labelledby', 'both']) {
    const page = b.navigate({
      kind: 'password',
      url: linkage === 'both' ? auth + '/log-in-or-create-account' : auth + '/log-in/password',
      form: { noValidate: true }, input: { name: 'current-password', autocomplete: 'current-password webauthn' },
      next: verified,
    })
    const label = page.form.append('label', { id: 'email-caption', innerText: linkage === 'label' ? '电子邮件地址' : 'Email address' })
    const identity = page.form.append('input', { id: 'login-identity', type: 'text', readOnly: true, value: email.toUpperCase() })
    if (linkage !== 'aria-labelledby') {
      label.for = identity.id
      identity.labels = [label]
    }
    if (linkage !== 'label') identity['aria-labelledby'] = label.id
    page.form.append('input', { type: 'hidden', name: 'username', hidden: true })
    assert.equal((await b.run()).status, 'success', linkage)
    assert.equal(identity.value, email.toUpperCase())
  }
  assert.deepEqual(b.clicks.map(click => click.kind), ['password', 'password', 'password'])
})

test('a visibly different labelled address conflicts with even a matching hidden username', async t => {
  const b = browser(t, { kind: 'password' })
  const label = b.page.form.append('label', { innerText: '邮箱' })
  b.page.form.append('input', { type: 'text', readOnly: true, labels: [label], value: 'other@example.test' })
  b.page.form.append('input', { type: 'hidden', name: 'username', value: email, hidden: true })
  assert.equal((await b.run()).status, 'mismatch')
  assert.equal(b.page.field.value, '')
  assert.ok(!b.calls.some(call => call.value === password))
})

test('unlabelled, unrelated, editable and hidden text inputs cannot identify a password account', async t => {
  const b = browser(t, {})
  for (const variant of ['unlabelled', 'different label', 'other form', 'editable', 'hidden']) {
    const page = b.navigate({ kind: 'password' })
    const owner = variant === 'other form' ? page.main.append('form') : page.form
    const label = owner.append('label', { id: 'caption', innerText: variant === 'different label' ? 'Display name' : 'Email address' })
    owner.append('input', {
      type: 'text', readOnly: variant !== 'editable', hidden: variant === 'hidden', value: email,
      'aria-labelledby': variant === 'unlabelled' ? undefined : label.id,
    })
    assert.equal((await b.run()).status, 'manual', variant)
    assert.equal(page.field.value, '')
  }
  assert.ok(!b.calls.some(call => call.value))
})

test('a named email control in another visible form can flag a conflict but cannot authorize the password', async t => {
  const b = browser(t, {})
  for (const address of [email, 'other@example.test']) {
    const page = b.navigate({ kind: 'password' })
    const unrelated = page.main.append('form')
    unrelated.append('input', { type: 'email', name: 'username', value: address })
    if (address !== email) page.form.append('input', { type: 'hidden', name: 'username', value: email, hidden: true })
    assert.equal((await b.run()).status, address === email ? 'manual' : 'mismatch')
    assert.equal(page.field.value, '')
  }
  assert.ok(!b.calls.some(call => call.value))
})

test('after an email submission, a safe password form waits for its own matching account to hydrate', async t => {
  const b = browser(t, {})
  for (const address of [email, 'other@example.test']) {
    let polls = 0
    const before = b.calls.length
    b.navigate({ kind: 'email', next: { kind: 'password', next: verified, onInject: outcome => {
      if (outcome !== 'waiting') return
      assert.equal(b.page.field.value, '')
      assert.ok(!b.calls.slice(before).some(call => call.value === password))
      if (++polls === 3) b.page.form.append('input', { type: 'hidden', name: 'username', hidden: true, value: address })
    } } })
    assert.equal((await b.run()).status, address === email ? 'success' : 'mismatch')
    assert.equal(polls, 3)
    if (address !== email) assert.ok(!b.calls.slice(before).some(call => call.value === password))
  }
  assert.deepEqual(b.clicks.map(click => click.kind), ['email', 'password', 'email'])
})

test('an email step alone cannot authorize a password form that does not identify its account', async t => {
  let waits = 0
  const b = browser(t, { kind: 'email', next: { kind: 'password', text: 'Enter your password', onInject: outcome => { if (outcome === 'waiting') waits++ } } })
  const outcome = await b.run()
  assert.equal(outcome.status, 'manual')
  assert.match(outcome.message, /邮箱/)
  assert.ok(waits > 0 && waits <= 10, 'the identity wait must be bounded')
  assert.deepEqual(b.clicks.map(click => click.kind), ['email'])
  assert.ok(!b.calls.some(call => call.value === password))
})

test('waiting for an account neither defers an unsafe form nor overrides user interaction', async t => {
  const b = browser(t, {})
  for (const changes of [{ form: { method: 'get' } }, { url: auth + '/password-reset' }]) {
    b.navigate({ kind: 'email', next: { kind: 'password', ...changes, onInject: outcome => assert.notEqual(outcome, 'waiting') } })
    assert.equal((await b.run()).status, 'manual')
  }
  b.navigate({ kind: 'email', next: { kind: 'password', onInject: outcome => {
    if (outcome !== 'waiting') return
    b.page.callbacks.pointerdown({ isTrusted: true })
    b.page.form.append('input', { type: 'hidden', name: 'username', value: email, hidden: true })
  } } })
  const outcome = await b.run()
  assert.equal(outcome.status, 'manual')
  assert.match(outcome.message, /停止/)
  assert.ok(!b.calls.some(call => call.value === password))
})

test('the entire displayed Unicode address must match before any password reaches the document', async t => {
  const b = browser(t, {})
  const selected = { ...account, email: 'selected@example.test' }
  for (const other of ['éselected@example.test', '\u0301selected@example.test', 'selected@example.test界']) {
    b.navigate({ kind: 'password', text: 'Account: ' + other })
    assert.equal((await b.run(selected)).status, 'mismatch', other)
    assert.equal(b.page.field.value, '')
  }
  assert.ok(!b.calls.some(call => call.value === password))
  b.navigate({ kind: 'password', text: 'ÉSELECTED@EXAMPLE.TEST', next: { kind: 'settings', text: 'Email\néselected@example.test' } })
  assert.equal((await b.run({ ...account, email: 'éselected@example.test' })).status, 'success')
  assert.equal(b.clicks.length, 1)
})

test('missing or invalid local TOTP seeds leave the authenticator input for the user', async t => {
  const challenge = { kind: 'totp', url: auth + '/mfa/totp', text: email + '\nEnter your authenticator code' }
  const b = browser(t, challenge)
  for (const seed of ['', 'not a valid 2fa seed 🌱']) {
    b.navigate(challenge)
    assert.equal((await b.run({ ...account, totpSecret: seed })).status, 'manual')
  }
  assert.equal(b.clicks.length, 0)
  assert.ok(!b.calls.some(call => call.value))
})

test('a matching settings email must not come from a conversation', async t => {
  const b = browser(t, { kind: 'settings', text: 'Email\n' + email, conversation: true })
  assert.equal((await b.run()).status, 'manual')
  assert.equal(b.urls.at(-1), settings)
  b.navigate({ ...verified, background: true })
  assert.equal((await b.run()).status, 'success')
  assert.equal(b.urls.at(-1), 'https://chatgpt.com/')
})

function staticAccountEmailRow(parent, address, { wrapCaption = false } = {}) {
  const row = parent.append('div')
  const title = row.append('div').append('div')
  for (const text of ['Email', 'The email address linked to your account']) {
    const container = title.append('div')
    const label = wrapCaption ? container.append('span') : container
    label.innerText = text
  }
  const value = row.append('div').append('span', { innerText: address })
  return { row, title, value }
}

test('the account settings email row keeps its description with its label and reads only the same row value', async t => {
  const b = browser(t, { kind: 'settings' })
  const { main } = b.page
  main.append('h1', { innerText: 'Account' })
  staticAccountEmailRow(main, email.toUpperCase())
  staticAccountEmailRow(main.append('article'), 'other@example.test')
  main.append('section', { innerText: 'Recovery contact\nrecovery@example.test' })
  assert.equal((await b.run()).status, 'success')
  assert.equal(b.urls.at(-1), 'https://chatgpt.com/')
  for (const role of ['tabpanel', 'dialog']) {
    const modal = b.navigate({ url: 'https://chatgpt.com/#settings/account' })
    staticAccountEmailRow(modal.main, email).row.role = role
    assert.equal((await b.run()).status, 'success', role)
  }
  const next = b.navigate({ kind: 'settings' })
  staticAccountEmailRow(next.main, email)
  staticAccountEmailRow(next.main, 'é' + email)
  assert.equal((await b.run()).status, 'mismatch')
  assert.equal(b.urls.at(-1), settings)
})

test('wrapped account settings captions verify an existing session without submitting credentials', async t => {
  const b = browser(t, { kind: 'settings' })
  staticAccountEmailRow(b.page.main, email, { wrapCaption: true })
  const outcome = await b.run()
  assert.equal(outcome.status, 'success')
  assert.equal(outcome.verdict, undefined)
  assert.deepEqual(b.urls, [settings, 'https://chatgpt.com/'])
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('wrapped account settings captions require visible static text', async t => {
  const b = browser(t, {})
  for (const [variant, change] of [
    ['hidden label', heading => { heading.children[0].hidden = true }],
    ['aria-hidden description wrapper', (_heading, description) => { description['aria-hidden'] = 'true' }],
    ['editable label wrapper', heading => { heading.contenteditable = 'true' }],
    ['editable description', (_heading, description) => { description.children[0].contenteditable = 'true' }],
    ['additional text in the label wrapper', heading => { heading.innerText = 'Recovery' }],
  ]) {
    const page = b.navigate({ kind: 'settings' })
    const { title } = staticAccountEmailRow(page.main, email, { wrapCaption: true })
    change(...title.children)
    assert.equal((await b.run()).status, 'manual', variant)
    assert.equal(b.urls.at(-1), settings, variant)
  }
  assert.deepEqual(b.edits, [])
  assert.deepEqual(b.clicks, [])
})

test('neighboring, editable, hidden and non-account branches cannot confirm the email in settings', async t => {
  const b = browser(t, {})
  for (const variant of ['description', 'account value', 'hidden section', 'different row', 'editable', 'conversation', 'another settings page']) {
    const url = variant === 'another settings page' ? 'https://chatgpt.com/settings/profile' : settings
    const page = b.navigate({ kind: 'settings', url })
    const parent = variant === 'conversation' ? page.main.append('article') : page.main.append('section', { hidden: variant === 'hidden section' })
    const { row, title, value } = staticAccountEmailRow(parent, email)
    if (variant === 'description') title.children[1].innerText = 'Contact address shown to others'
    if (variant === 'account value') value.hidden = true
    if (variant === 'different row') {
      row.children.pop()
      page.main.append('div').append('div').append('span', { innerText: email })
    }
    if (variant === 'editable') value.contenteditable = 'true'
    assert.equal((await b.run()).status, 'manual', variant)
    assert.equal(b.urls.at(-1), url)
  }
})

test('the detailed account row is checked again before leaving settings', async t => {
  const b = browser(t, { kind: 'settings' })
  const { value } = staticAccountEmailRow(b.page.main, email)
  b.page.onInject = (outcome, request) => {
    if (outcome === 'success' && !request.stage) value.innerText = 'other@example.test'
  }
  assert.equal((await b.run()).status, 'mismatch')
  assert.equal(b.urls.at(-1), settings)
})

test('a visible composer or conversation cannot hide or impersonate a real settings account', async t => {
  const b = browser(t, { kind: 'settings', composer: 'Email\n' + email })
  assert.equal((await b.run()).status, 'manual')
  b.navigate({ ...verified, composer: 'Email\nother@example.test' })
  Object.defineProperty(b.page.main.append('svg'), 'innerText', { value: undefined })
  assert.equal((await b.run()).status, 'success')
  b.navigate({ kind: 'settings', conversation: true, text: 'Email\n' + email, composer: 'Email\n' + email })
  const section = b.page.main.append('section')
  section.append('span', { innerText: 'Email' })
  section.append('bdi', { innerText: 'é' + email })
  assert.equal((await b.run()).status, 'mismatch')
  assert.equal(b.urls.at(-1), settings)
  assert.ok(!b.calls.some(call => call.value === password))
})

test('cancel between inspection and filling does not send a password', async t => {
  const b = browser(t, { kind: 'password', text: email, onInject: outcome => { if (outcome === 'password') b.controller.abort() } })
  assert.equal((await b.run()).status, 'manual')
  assert.ok(!b.calls.some(call => call.value))
})

test('trusted interaction between filling and submission stops even across navigation', async t => {
  const b = browser(t, { kind: 'password', text: email, onInject: outcome => {
    if (outcome !== 'filled') return
    b.page.callbacks.pointerdown({ isTrusted: true })
    b.navigate({ kind: 'password', text: email })
  } })
  assert.equal((await b.run()).status, 'manual')
  assert.deepEqual(b.clicks, [])
})

test('a lost response after a submit cannot submit the same stage again', async t => {
  const b = browser(t, { kind: 'password', text: email, loseSubmit: true })
  assert.equal((await b.run()).status, 'manual')
  assert.equal(b.clicks.length, 1)
})

test('a replaced inspected document is never injected by tab ID with its credentials', async t => {
  const b = browser(t, { kind: 'password', text: email, onInject: outcome => {
    if (outcome === 'password') b.navigate({ kind: 'password', url: 'https://external.example.test/', text: email })
  } })
  assert.equal((await b.run()).status, 'manual')
  assert.ok(!b.calls.some(call => call.value))
})

test('only a submitted saved credential and the selected verified account produce a positive receipt', async t => {
  const b = browser(t, { kind: 'password', text: email, next: verified })
  assert.equal((await b.run()).verdict, 'success')
  b.navigate(verified)
  assert.equal((await b.run()).verdict, undefined)
  b.navigate({ kind: 'password', text: email, next: { kind: 'settings', text: 'Email\nother@example.test' } })
  assert.equal((await b.run()).verdict, undefined)
})

test('explicit password rejection is distinct from network, rate limit and challenge outcomes', async t => {
  const b = browser(t, {})
  for (const [alert, verdict] of [['Incorrect email or password.', 'rejected'], ['Too many requests', undefined], ['Unable to connect', undefined], ['Expired code', undefined]]) {
    b.navigate({ kind: 'password', text: email, next: { kind: 'password', text: email, alert } })
    assert.equal((await b.run()).verdict, verdict)
  }
  b.navigate({ kind: 'password', text: email, alert: 'Incorrect email or password.' })
  assert.equal((await b.run()).verdict, undefined)
  b.navigate({ kind: 'password', text: email, next: { title: 'Security verification' } })
  const awaiting = await b.run({ ...account, attempt: 'a'.repeat(32) })
  assert.equal(awaiting.waitForIdentity, true)
  assert.equal(awaiting.verdict, undefined)
})

const passwordPage = auth + '/log-in/password?auth_page=fixture'
const timeoutText = 'Oops, an error occurred!\nOperation timed out'

test('a password timeout can restore and submit the form in the same document', async t => {
  const b = browser(t, { kind: 'password', url: passwordPage, text: email })
  const { main, form, field } = b.page
  const submit = form.querySelector('button')
  const normalClick = submit.onClick
  let retries = 0
  submit.onClick = () => {
    normalClick()
    if (retries) return b.navigate(verified)
    main.children = []
    main.innerText = ''
    const error = main.append('div', { role: 'alert', innerText: timeoutText })
    error.append('button', { type: 'button', innerText: 'Try again' }).onClick = () => {
      retries++
      main.children = [form]
      main.innerText = email
      field.value = ''
    }
  }

  assert.equal((await b.run()).verdict, 'success')
  assert.equal(retries, 1)
  assert.deepEqual(b.clicks.map(click => [click.kind, click.value]), [['password', password], ['password', password]])
  assert.equal(b.calls.find(call => call.stage === 'retryPassword').value, undefined)
  assert.deepEqual(b.urls, [passwordPage, settings, 'https://chatgpt.com/'])
})

test('a timeout retry can restart the login form even when navigation loses its script reply', async t => {
  let retries = 0
  const recovered = { kind: 'email', next: { kind: 'password', text: email, next: verified } }
  const failure = {
    url: passwordPage, text: timeoutText, loseSubmit: true,
    onTabPoll({ main }) {
      if (main.querySelector('a')) return
      main.append('a', { href: auth + '/log-in', innerText: 'Try again' }).onClick = () => {
        retries++
        b.navigate(recovered)
      }
    },
  }
  const b = browser(t, { kind: 'email', next: { kind: 'password', text: email, next: failure } })
  assert.equal((await b.run()).verdict, 'success')
  assert.equal(retries, 1)
  assert.deepEqual(b.clicks.map(click => click.kind), ['email', 'password', 'email', 'password'])
})

test('a password receipt from before the retry cannot release the restored form from its document', async t => {
  let retried = false, progress, oldReceipt
  const b = browser(t, { kind: 'password', url: passwordPage, text: email, onInject(answer, payload) {
    const { main, field } = b.page
    if (retried && answer === 'password' && field.value && !progress) {
      progress = main.append('div', { role: 'progressbar' })
    } else if (progress && answer === 'waiting' && payload.stage === 'password') {
      assert.ok(oldReceipt)
      void deliver(oldReceipt)
      b.navigate({ kind: 'password', text: email, next: verified })
    }
  } })
  const runtime = globalThis.chrome.runtime
  const deliver = runtime.sendMessage
  runtime.sendMessage = async message => {
    if (message.type === 'keypouch-login-submitted' && message.stage === 'password' && !retried) oldReceipt = message
    else return deliver(message)
  }
  const { main, form, field, callbacks } = b.page
  const submit = form.querySelector('button')
  submit.onClick = () => {
    callbacks.submit({ target: form, submitter: submit })
    main.children = []
    main.innerText = timeoutText
    main.append('button', { innerText: 'Try again' }).onClick = () => {
      retried = true
      main.children = [form]
      main.innerText = email
      field.value = ''
    }
  }

  assert.equal((await b.run()).status, 'manual')
  assert.ok(retried && oldReceipt)
  assert.ok(b.urls.includes(auth + '/log-in/password'))
  assert.ok(!b.calls.some(call => call.stage === 'password' && call.url !== passwordPage))
})

test('a persistent password timeout waits for the retry control and stops after two attempts', async t => {
  const retryTimes = []
  const b = browser(t, { url: passwordPage, text: timeoutText })
  const retry = b.page.main.append('button', { innerText: 'Try again', disabled: true })
  let polls = 0
  b.page.onTabPoll = () => { if (++polls === 3) retry.disabled = false }
  retry.onClick = () => retryTimes.push(Date.now())

  const outcome = await b.run()
  assert.equal(outcome.status, 'manual')
  assert.match(outcome.message, /密码登录页请求超时/)
  assert.equal(outcome.verdict, undefined)
  assert.equal(retryTimes.length, 2)
  assert.ok(retryTimes[1] - retryTimes[0] >= 2000)
  assert.deepEqual(b.urls, [passwordPage])
  assert.deepEqual(b.edits, [])
})

test('retry ignores other errors, other routes and untrusted controls, and rechecks the original document', async t => {
  const b = browser(t, {})
  let retries = 0
  for (const [page, button] of [
    [{ url: passwordPage, text: 'Oops, an error occurred!\nToo many requests' }],
    [{ url: auth + '/email-verification', text: timeoutText }],
    [{ url: passwordPage, text: timeoutText, title: 'Security verification' }],
    [{ url: passwordPage, text: timeoutText, alert: 'Incorrect password.' }],
    [{ url: passwordPage, text: timeoutText }, { href: 'https://example.test/' }],
  ]) {
    const current = b.navigate(page)
    current.main.append(button?.href ? 'a' : 'button', { innerText: 'Try again', ...button }).onClick = () => { retries++ }
    await b.run()
  }

  const error = b.navigate({ url: passwordPage, text: timeoutText })
  const form = error.main.append('form', { action: passwordPage, method: 'get' })
  form.append('input', { type: 'password', value: password, hidden: true })
  form.append('button', { innerText: 'Try again', type: 'submit' }).onClick = () => { retries++ }
  assert.match((await b.run()).message, /密码登录页请求超时/)

  const current = b.navigate({ url: passwordPage, text: timeoutText, onInject: outcome => {
    if (outcome === 'retryPassword') b.navigate(verified)
  } })
  current.main.append('button', { innerText: 'Try again' }).onClick = () => { retries++ }
  assert.equal((await b.run()).status, 'success')
  assert.equal(retries, 0)
  assert.deepEqual(b.edits, [])
})

test('manual challenge completion reads only account identity in a background tab and closes it', async t => {
  const b = browser(t, verified)
  const inspected = []
  globalThis.chrome.tabs.get = async () => ({ id: tabId, windowId: 2, url: 'https://chatgpt.com/' })
  globalThis.chrome.tabs.create = async options => {
    assert.deepEqual(options, { windowId: 2, url: settings, active: false })
    return { id: 707 }
  }
  let closed
  globalThis.chrome.tabs.remove = async id => { closed = id }
  globalThis.chrome.scripting.executeScript = async call => {
    if (call.target.tabId === tabId) return [{ frameId: 0, result: 'signedIn' }]
    assert.equal(call.target.tabId, 707)
    const [payload] = call.args
    inspected.push(payload)
    return [{ frameId: 0, result: await vm.runInContext('(' + call.func.toString() + ')(payload)', Object.assign(b.page.world, { payload })) }]
  }
  assert.equal(await verifyAfterChallenge(tabId, email, b.controller.signal), 'success')
  assert.equal(closed, 707)
  assert.equal(inspected.length, 1)
  assert.deepEqual(Object.keys(inspected[0]).sort(), ['email', 'id', 'receiptOnly', 'redirectPages'])
  b.navigate({ kind: 'settings', text: 'Email\nother@example.test' })
  assert.equal(await verifyAfterChallenge(tabId, email, b.controller.signal), undefined)
})
