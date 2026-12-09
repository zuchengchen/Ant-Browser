import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./mofa_platform_login.js', import.meta.url), 'utf8')
const origin = 'https://platform.openai.com'
const email = 'laberhuard8332@outlook.com'
const loginURL = origin + '/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview'

function fixture({
  url = loginURL, emailText = email, loginText = 'Log in', extra, password, otherEmail, hit,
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
    checkVisibility() { return !this.hidden }
    getBoundingClientRect() { return {x: 20, y: 0, width: 80, height: 24} }
    contains(node) { return node === this || node === this.hit }
    click() {
      this.clicks++
      if (this.navigate !== false) location.href = origin + '/settings/organization/billing/overview'
    }
  }
  const login = new Element({tagName: 'BUTTON', type: 'submit', innerText: loginText})
  const controls = [login]
  if (extra) controls.push(new Element({tagName: 'BUTTON', type: 'button', innerText: extra}))
  const secret = password ? new Element({tagName: 'INPUT', type: 'password'}) : null
  const bodyText = ['Log in to OpenAI', emailText, otherEmail].filter(Boolean).join('\n')
  const document = {
    readyState: 'complete',
    body: {innerText: bodyText},
    querySelectorAll(selector) {
      if (selector.includes('input[type="password"]') || selector.includes('input[type="email"]')) {
        return secret ? [secret] : []
      }
      if (selector.includes('button')) return controls
      return []
    },
    elementFromPoint: () => hit === undefined ? login : hit,
  }
  let time = 100_000
  const run = () => runInNewContext(source, {
    URL, document, window, location,
    Date: {now: () => time},
    setTimeout(resolve) { time += 250; resolve() },
  })([url, email])
  return {login, controls, run, location}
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

test('leaves password forms, other accounts and foreign next pages for the user', async () => {
  for (const options of [
    {password: true},
    {otherEmail: 'other@example.test'},
    {emailText: 'someone@example.test'},
    {url: origin + '/login?next=https://elsewhere.example.test/'},
    {url: 'https://auth.openai.com/login?next=%2Fsettings%2Forganization%2Fbilling%2Foverview'},
    {hit: {}},
    {loginText: 'Log in with a different account'},
  ]) {
    const page = fixture(options)
    assert.equal(await page.run(), 'manual')
    assert.equal(page.login.clicks, 0)
  }
})
