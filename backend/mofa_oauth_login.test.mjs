import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./mofa_oauth_login.js', import.meta.url), 'utf8')
const origin = 'https://auth.openai.com'
const email = 'tester+ant@example.test'

function fixture(path = '/log-in') {
  const location = new URL(path, origin)
  const password = location.pathname === '/log-in/password'
  const listeners = new Map()
  const window = {
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener: type => listeners.delete(type),
  }
  window.top = window
  const page = {location, window, listeners, passwordReads: 0, submissions: 0, navigateOnClick: true}
  const scope = {innerText: ''}
  const form = {
    elements: [], action: location.origin + location.pathname, method: 'post', target: '',
    tagName: 'FORM', contains(node) {
      if (form.elements.includes(node)) return true
      for (; node; node = node.parentElement) if (node === form) return true
      return false
    }, closest: () => scope, checkValidity: () => true,
  }
  class Element {
    constructor(options) {
      this.isConnected = true
      this.position = form.elements.length * 50
      this.attributes = {}
      this.innerText = ''
      this.clicks = 0
      Object.assign(this, options)
    }
    matches(selector) {
      return selector === ':disabled' ? this.disabled : [':autofill', 'input:autofill'].includes(selector) && this.autofilled
    }
    get isContentEditable() {
      if (!this.hasAttribute('contenteditable')) return !!this.parentElement?.isContentEditable
      return this.getAttribute('contenteditable') !== 'false'
    }
    getAttribute(key) { return this.attributes[key] ?? null }
    hasAttribute(key) { return Object.hasOwn(this.attributes, key) }
    closest(selector) {
      for (let node = this; node; node = node.parentElement) {
        if (selector.split(',').some(part => part.toUpperCase() === node.tagName)) return node
        if (selector.includes('a[href]') && node.tagName === 'A' && node.hasAttribute('href')) return node
        if (node.getAttribute?.('role') && selector.includes('[role="' + node.getAttribute('role') + '"]')) return node
        if (selector.split(',').some(part => /^\[([\w-]+)\]$/.test(part) && node.hasAttribute?.(part.slice(1, -1)))) return node
      }
      return null
    }
    checkVisibility() { return !this.hidden }
    getBoundingClientRect() { return {x: this.position, y: 0, width: 41, height: 20} }
    contains(node) { return node === this }
    click() {
      this.clicks++
      page.submissions++
      listeners.get('submit')?.({target: this.form})
      if (page.navigateOnClick) location.href = origin + (password ? '/consent' : '/log-in/password')
    }
  }
  class Input extends Element {
    get value() {
      if (this.type === 'password') {
        page.passwordReads++
        throw new Error('The document must never read the password')
      }
      return this.text ?? ''
    }
    set value(value) {
      if (this.type === 'password') {
        this.storedPassword = value
        this.onValue?.()
        return
      }
      this.text = value
      this.onValue?.()
    }
    dispatchEvent(event) {
      this.events.push(event.type)
      this.onEvent?.(event)
    }
  }
  const input = options => {
    const node = new Input({form, tagName: 'INPUT', autocomplete: '', labels: [], events: [], ...options})
    form.elements.push(node)
    return node
  }
  const submit = (intent, innerText) => {
    const node = new Element({form, tagName: 'BUTTON', type: 'submit', name: 'intent', value: intent, innerText})
    form.elements.push(node)
    return node
  }
  const field = input({type: password ? 'password' : 'email', name: password ? 'current-password' : 'email', autocomplete: password ? 'current-password' : 'email'})
  const button = submit(password ? 'validate' : 'email', 'Continue')
  const sendCode = password ? submit('passwordless_login_send_otp', 'Email me a code') : undefined
  const providers = password ? [] : ['google', 'apple', 'microsoft'].map(provider => submit(provider, 'Continue with ' + provider))
  const document = {
    baseURI: location.href, readyState: 'complete', body: scope, title: '',
    querySelector: selector => selector === 'base[target]' && page.baseTarget ? {target: page.baseTarget} : null,
    querySelectorAll(selector) {
      if (selector === 'input') return form.elements.filter(node => node.tagName === 'INPUT')
      if (selector.includes('iframe') && page.challenge) return [new Element({})]
      if (selector.includes('[role="alert"]') && page.error) return [new Element({innerText: page.error})]
      return []
    },
    elementFromPoint(x) {
      if (page.overlay && x >= field.position && x < field.position + 41) return page.overlay
      return form.elements.find(node => !node.occluded && !node.hidden && x >= node.position && x < node.position + 41) ?? null
    },
  }
  Object.assign(page, {field, form, button, sendCode, providers, document, scope, submit, input, Element})
  let time = 100_000
  page.run = (address = location.href, secret = '') => runInNewContext(source, {
    URL, Event, InputEvent: Event, document, window, location, HTMLInputElement: Input, Date: {now: () => time},
    setTimeout(resolve, delay) { time += delay; page.onPause?.(); resolve() },
  })([address, email, secret])
  return page
}

test('submits the verified address through the email action among three identity providers', async () => {
  const page = fixture()
  page.providers[0].innerText = 'Continue'
  page.button.disabled = true
  page.field.onEvent = () => { page.button.disabled = false }
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.field.value, email)
  assert.deepEqual(page.field.events, ['input', 'change'])
  assert.equal(page.button.clicks, 1)
  assert.ok(page.providers.every(provider => !provider.clicks))

  const filled = fixture()
  filled.field.value = email.toUpperCase()
  assert.equal(await filled.run(), 'submitted')
  assert.deepEqual(filled.field.events, [])
})

function coverEmailWithLabel(page, ...tags) {
  const label = new page.Element({tagName: 'LABEL', control: page.field, parentElement: page.form})
  page.field.labels.push(label)
  page.overlay = tags.reduce((parentElement, tagName) => new page.Element({tagName, parentElement}), label)
  return label
}

test('a bound floating label leaves the verified email ready for a user click', async () => {
  for (const [tags, moveAfterFill, existing] of [[[], false, ''], [['DIV', 'SPAN'], true, ''], [['DIV'], false, email.toUpperCase()]]) {
    const page = fixture()
    page.field.value = existing
    coverEmailWithLabel(page, ...tags)
    if (moveAfterFill) page.field.onValue = () => { page.overlay = null }
    page.field.onEvent = () => page.button.click() // This site would submit on input.
    assert.equal(await page.run(), 'email_ready')
    assert.equal(page.field.value, existing || email)
    assert.deepEqual(page.field.events, [])
    assert.ok(page.form.elements.every(node => !node.clicks))
    assert.equal(page.submissions, 0)
    assert.equal(page.location.pathname, '/log-in')
  }
})

test('a static label in a focusable main or dialog leaves Continue to the user', async () => {
  for (const role of ['main', 'dialog']) {
    const page = fixture()
    page.form.parentElement = new page.Element({tagName: 'MAIN', attributes: {role, tabindex: '-1'}})
    coverEmailWithLabel(page, 'DIV')
    assert.equal(await page.run(), 'email_ready')
    assert.equal(page.field.value, email)
    assert.equal(page.button.clicks, 0)
    assert.equal(page.submissions, 0)
  }
})

test('unrelated or interactive overlays and changed accounts hand off without submitting', async () => {
  for (const setup of [
    (page, label) => { page.field.labels = [] },
    (page, label) => { label.control = page.button },
    (page, label) => { label.parentElement = {tagName: 'FORM'} },
    page => { page.overlay = new page.Element({tagName: 'DIV', parentElement: page.form}) },
    page => { page.overlay.attributes.role = 'button' },
    (page, label) => { label.attributes.contenteditable = 'true' },
    ...[{tagName: 'BUTTON'}, {tagName: 'A', attributes: {href: '#other'}}, {tagName: 'DIV', attributes: {role: 'button'}},
      {tagName: 'DIV', attributes: {contenteditable: 'true'}}].map(props => (page, label) => {
      label.parentElement = new page.Element({...props, parentElement: page.form})
    }),
    page => { page.overlay.attributes.tabindex = '0' },
    page => { page.field.value = 'other@example.test' },
    page => { page.button.occluded = true },
    page => { page.button.disabled = true },
    ...['A', 'BUTTON', 'INPUT', 'IFRAME'].map(tag => page => { page.overlay.parentElement.tagName = tag }),
  ]) {
    const page = fixture()
    const label = coverEmailWithLabel(page, 'DIV', 'SPAN')
    setup(page, label)
    const before = page.field.value
    assert.equal(await page.run(), 'manual')
    assert.equal(page.field.value, before)
    assert.deepEqual(page.field.events, [])
    assert.ok(page.form.elements.every(node => !node.clicks))
    assert.equal(page.submissions, 0)
  }
})

test('leaves unrelated, ambiguous, obstructed and verification forms for the user', async () => {
  for (const setup of [
    p => { p.field.value = 'another@example.test' },
    p => { p.input({type: 'email', name: 'email'}) },
    p => { p.submit('email', 'Continue') },
    p => { p.button.value = 'google' },
    p => { p.button.value = 'validate' },
    p => { p.button.occluded = true },
    p => { p.field.occluded = true },
    p => { p.button.hidden = true },
    p => { p.field.readOnly = true },
    p => { p.input({type: 'tel', name: 'otp'}) },
    p => { p.challenge = true },
    p => { p.error = 'This sign-in attempt expired' },
    p => { p.onPause = () => p.listeners.get('pointerdown')?.({isTrusted: true}) },
  ]) {
    const p = fixture()
    setup(p)
    const original = p.field.value
    assert.equal(await p.run(), 'manual')
    assert.equal(p.field.value, original)
    assert.ok(p.form.elements.every(node => !node.clicks))
  }
})

test('requires the owned main document and its same-origin, same-tab login POST', async () => {
  for (const path of ['/consent', '/log-in-or-create-account', '/create-account', '/email-verification',
    'https://auth.openai.com.example.test/log-in', 'http://auth.openai.com/log-in', 'https://user@auth.openai.com/log-in']) {
    const p = fixture(path)
    assert.equal(await p.run(), 'manual')
    assert.equal(p.field.value, '')
  }
  for (const setup of [
    p => { p.window.top = {} },
    p => { p.form.action = 'https://elsewhere.example.test/log-in' },
    p => { p.form.action = '/create-account' },
    p => { p.form.method = 'get' },
    p => { p.form.target = '_blank' },
    p => { p.baseTarget = '_blank' },
    p => { p.button.attributes.formaction = p.button.formAction = 'https://elsewhere.example.test/log-in' },
    p => { p.button.attributes.formaction = p.button.formAction = 'https://user@auth.openai.com/log-in' },
    p => { p.button.attributes.formmethod = 'GET' },
    p => { p.button.attributes.formtarget = 'new-window' },
  ]) {
    const p = fixture()
    setup(p)
    assert.equal(await p.run(), 'manual')
    assert.equal(p.field.value, '')
    assert.equal(p.button.clicks, 0)
  }
  assert.equal(await fixture().run(origin + '/log-in?different-document'), 'submitted')
})

test('submits a stored password without reading the field', async () => {
  const p = fixture('/log-in/password')
  p.scope.innerText = 'Enter your password\n' + email
  p.button.value = 'password'
  p.sendCode.innerText = 'Continue'
  assert.equal(await p.run(undefined, ' stored-pass '), 'submitted')
  assert.equal(p.field.storedPassword, ' stored-pass ')
  assert.equal(p.passwordReads, 0)
  assert.equal(p.button.clicks, 1)
  assert.equal(p.sendCode.clicks, 0)
})

test('keeps submitting after the password form is briefly not ready', async () => {
  const p = fixture('/log-in/password')
  p.scope.innerText = 'Enter your password\n' + email
  p.button.value = 'password'
  p.sendCode.innerText = 'Continue'
  p.button.disabled = true
  let hidden = 0
  const original = p.button.hidden
  p.field.onEvent = event => {
    if (event.type === 'change') p.button.disabled = false
    if (hidden) return
    hidden = 1
    p.button.hidden = true
  }
  p.onPause = () => {
    if (hidden === 1) {
      hidden = 2
      p.button.hidden = original
    }
  }
  assert.equal(await p.run(undefined, ' stored-pass '), 'submitted')
  assert.equal(p.button.clicks, 1)
  assert.ok(p.field.events.includes('change'))
})

test('a password page with a username field and footer email still submits a stored password', async () => {
  const p = fixture('/log-in/password')
  p.scope.innerText = 'Enter your password\n' + email + '\nprivacy@openai.com'
  p.button.value = 'password'
  p.sendCode.innerText = 'Continue'
  p.input({type: 'email', name: 'username', autocomplete: 'username', readOnly: true, value: email})
  p.form.action = origin + '/log-in/password?state=fixture'
  assert.equal(await p.run(undefined, ' stored-pass '), 'submitted')
  assert.equal(p.button.clicks, 1)
  assert.equal(p.passwordReads, 0)
})

test('empty action, hidden fields and a Continue button still submit a stored password', async () => {
  for (const setup of [
    p => { p.form.action = '' },
    p => { p.form.action = origin + '/u/log-in/password' },
    p => { p.input({type: 'hidden', name: 'state', value: 'oauth-state'}) },
    p => { p.button.type = 'button' },
  ]) {
    const p = fixture('/log-in/password')
    p.scope.innerText = 'Enter your password\n' + email
    p.button.value = 'password'
    p.sendCode.innerText = 'Continue'
    setup(p)
    assert.equal(await p.run(undefined, ' stored-pass '), 'submitted')
    assert.equal(p.button.clicks, 1)
    assert.equal(p.passwordReads, 0)
  }
})

test('a password visibility control over the field still submits a stored password', async () => {
  const p = fixture('/log-in/password')
  p.scope.innerText = 'Enter your password\n' + email + '\nprivacy@openai.com'
  p.button.value = 'password'
  p.button.innerText = 'Continue\n'
  p.sendCode.innerText = 'Continue'
  p.overlay = new p.Element({tagName: 'BUTTON', parentElement: p.form})
  p.button.disabled = true
  p.field.onEvent = () => { p.button.disabled = false }
  assert.equal(await p.run(undefined, ' stored-pass '), 'submitted')
  assert.equal(p.field.storedPassword, ' stored-pass ')
  assert.equal(p.passwordReads, 0)
  assert.equal(p.button.clicks, 1)
  assert.equal(p.sendCode.clicks, 0)
})

test('continues only with a browser-autofilled password and one identified account', async () => {
  for (const [identity, autofilled] of [['label', true], ['label', false], ['text', true]]) {
    const p = fixture('/log-in/password')
    if (identity === 'label') {
      const label = {innerText: 'Email'}
      p.document.getElementById = id => id === 'account-email-label' ? label : null
      p.input({type: 'text', name: '', labels: [label], attributes: {'aria-labelledby': 'account-email-label'},
        readOnly: true, value: email.toUpperCase()})
    } else {
      p.scope.innerText = 'Enter your password\n' + email.toUpperCase()
      p.button.value = 'password'
    }
    p.sendCode.innerText = 'Continue'
    p.field.autofilled = autofilled
    assert.equal(await p.run(), autofilled ? 'submitted' : 'manual')
    assert.equal(p.passwordReads, 0)
    assert.equal(p.button.clicks, Number(autofilled))
    assert.equal(p.sendCode.clicks, 0)
  }
  for (const setup of [
    p => { p.field.autofilled = false },
    p => { p.scope.innerText = '' },
    p => { p.scope.innerText = 'user@example.test' },
    p => { p.input({type: 'text', name: 'username', readOnly: true, value: 'user@example.test'}) },
    p => { p.field.autocomplete = 'new-password' },
    p => { p.scope.innerText = ''; p.input({type: 'text', name: 'referrer', readOnly: true, value: email}) },
  ]) {
    const p = fixture('/log-in/password')
    p.scope.innerText = email
    p.field.autofilled = true
    setup(p)
    assert.equal(await p.run(), 'manual')
    assert.equal(p.passwordReads, 0)
    assert.equal(p.button.clicks, 0)
    assert.equal(p.sendCode.clicks, 0)
  }
})

test('never resubmits when the site posts on input, changes the field, or stays on the form', async () => {
  const posted = fixture()
  posted.field.onEvent = () => {
    posted.listeners.get('submit')({target: posted.form})
    posted.location.href = origin + '/log-in/password'
  }
  assert.equal(await posted.run(), 'submitted')
  assert.equal(posted.button.clicks, 0)
  const changed = fixture()
  changed.field.onEvent = () => { changed.field.value = 'another@example.test' }
  assert.equal(await changed.run(), 'manual')
  assert.equal(changed.button.clicks, 0)
  const stalled = fixture()
  stalled.navigateOnClick = false
  assert.equal(await stalled.run(), 'manual')
  assert.equal(stalled.button.clicks, 1)
  assert.equal(stalled.listeners.size, 0)
})
