import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./mofa_platform_login.js', import.meta.url), 'utf8')
const origin = 'https://platform.openai.com'
const email = 'laberhuard8332@outlook.com'
const loginURL = origin + '/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview'

function fixture({
  url = loginURL, emailText = email, loginText = 'Log in', extra, extras = [], password, emailInput, otherEmail, hit, next,
} = {}) {
  const location = new URL(url)
  const listeners = new Map()
  const window = {
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener: type => listeners.delete(type),
  }
  window.top = window
  class Element {
    constructor(options) {
      this.isConnected = true
      this.attributes = {}
      this.innerText = ''
      this.clicks = 0
      Object.assign(this, options)
    }
    matches(selector) { return selector === ':disabled' ? this.disabled : false }
    getAttribute(key) { return this.attributes[key] ?? null }
    closest() { return null }
    focus() {}
    select() {}
    checkVisibility() { return !this.hidden }
    getBoundingClientRect() { return {x: 20, y: 0, width: 80, height: 24} }
    contains(node) { return node === this || node === this.hit }
    dispatchEvent() {}
    click() {
      this.clicks++
      if (this.navigate !== false) location.href = next || origin + '/settings/organization/billing/overview'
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
        return
      }
      this.text = value
    }
    dispatchEvent(event) {
      this.events.push(event.type)
      if (event.type === 'change') page.login.disabled = false
    }
  }
  const login = new Element({tagName: 'BUTTON', type: 'submit', innerText: loginText})
  const controls = [login]
  if (extra) controls.push(new Element({tagName: 'BUTTON', type: 'button', innerText: extra}))
  for (const text of extras) controls.push(new Element({tagName: 'BUTTON', type: 'button', innerText: text}))
  const form = {}
  const secret = password ? new Input({tagName: 'INPUT', type: 'password', autocomplete: 'current-password', form, events: []}) : null
  const mailbox = emailInput ? new Input({tagName: 'INPUT', type: 'email', name: 'username', autocomplete: 'username', form, events: []}) : null
  if (password || emailInput) login.disabled = true
  const bodyText = ['Log in to OpenAI', emailText, otherEmail].filter(Boolean).join('\n')
  const page = {passwordReads: 0}
  const document = {
    readyState: 'complete',
    body: {innerText: bodyText},
    querySelectorAll(selector) {
      const inputs = [mailbox, secret].filter(Boolean)
      if (selector === 'input' || selector === 'input,textarea') return inputs
      if (selector === '*') return [...inputs, ...controls]
      if (selector.includes('input[type="password"]')) return secret ? [secret] : []
      if (selector.includes('input[type="email"]')) return mailbox ? [mailbox] : []
      if (selector.includes('button')) return controls
      return []
    },
    elementFromPoint: () => hit === undefined ? login : hit,
  }
  let time = 100_000
  const run = (pass = '') => runInNewContext(source, {
    URL, Event, InputEvent: Event, PointerEvent: Event, MouseEvent: Event, KeyboardEvent: Event,
    document, window, location, HTMLInputElement: Input,
    Date: {now: () => time},
    setTimeout(resolve) { time += 250; resolve() },
  })([url, email, pass])
  return Object.assign(page, {login, controls, secret, mailbox, run, location})
}

test('clicks Log in when the verified account is already signed in', async () => {
  const page = fixture()
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.login.clicks, 1)
  assert.equal(page.location.pathname, '/settings/organization/billing/overview')
})

test('clicks Continue as the verified account and ignores a different-account action', async () => {
  const page = fixture({loginText: 'Continue as ' + email, extra: 'Log in with a different account'})
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.login.clicks, 1)
  assert.equal(page.controls[1].clicks, 0)
})

test('fills the instance email then clicks Continue', async () => {
  const page = fixture({
    emailText: '',
    emailInput: true,
    loginText: 'Continue',
    next: origin + '/settings/organization/billing/overview',
  })
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.mailbox.value, email)
  assert.equal(page.login.clicks, 1)
  assert.equal(page.location.pathname, '/settings/organization/billing/overview')
})

test('clicks the email Continue and ignores Continue with Google', async () => {
  const page = fixture({
    emailText: '',
    emailInput: true,
    loginText: 'Continue',
    extra: 'Continue with Google',
    extras: ['Continue with Apple', 'Continue with Microsoft', 'Continue with phone'],
  })
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.mailbox.value, email)
  assert.equal(page.login.clicks, 1)
  assert.ok(page.controls.slice(1).every(button => button.clicks === 0))
})

test('fills a placeholder email field even if the login URL gains extra query', async () => {
  const page = fixture({
    url: loginURL + '&product_context=billing',
    emailText: '',
    emailInput: true,
    loginText: 'Continue',
  })
  page.mailbox.type = 'text'
  page.mailbox.name = ''
  page.mailbox.autocomplete = ''
  page.mailbox.placeholder = 'Email address'
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.mailbox.value, email)
  assert.equal(page.login.clicks, 1)
})

test('submits a stored password when the platform login shows a password form', async () => {
  const page = fixture({password: true})
  assert.equal(await page.run(' stored-pass '), 'submitted')
  assert.equal(page.secret.storedPassword, ' stored-pass ')
  assert.equal(page.passwordReads, 0)
  assert.equal(page.login.clicks, 1)
})

test('starts the password login when no signed-in account is shown', async () => {
  const page = fixture({
    emailText: '',
    next: 'https://auth.openai.com/log-in/password',
  })
  assert.equal(await page.run(' stored-pass '), 'submitted')
  assert.equal(page.login.clicks, 1)
  assert.equal(page.location.hostname, 'auth.openai.com')
})

test('leaves other accounts and foreign next pages for the user', async () => {
  for (const options of [
    {otherEmail: 'other@example.test'},
    {emailText: 'someone@example.test'},
    {url: origin + '/login?next=https://elsewhere.example.test/'},
    {url: 'https://auth.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview'},
    {hit: {}},
    {loginText: 'Log in with a different account'},
  ]) {
    const page = fixture(options)
    assert.equal(await page.run(' stored-pass '), 'manual')
    assert.equal(page.login.clicks, 0)
  }
})
