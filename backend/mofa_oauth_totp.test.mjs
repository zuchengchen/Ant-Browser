import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./mofa_oauth_totp.js', import.meta.url), 'utf8')
const origin = 'https://auth.openai.com'
const challenge = origin + '/mfa-challenge/6b031a194e6481918028856726f7ce48'

function fixture() {
  const location = new URL(challenge)
  const listeners = new Map()
  const window = {
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener: type => listeners.delete(type),
  }
  window.top = window
  const page = {location, window, submissions: 0, navigateOnClick: true}
  const form = {
    elements: [], action: location.href, method: 'post',
    tagName: 'FORM', contains(node) { return form.elements.includes(node) },
    requestSubmit(button) { (button || page.button).click() },
  }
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
    getBoundingClientRect() { return {x: 10, y: 0, width: 80, height: 24} }
    click() {
      this.clicks++
      page.submissions++
      if (page.navigateOnClick) location.href = origin + '/consent'
    }
  }
  class Input extends Element {
    get value() { return this.text ?? '' }
    set value(value) { this.text = value; this.onValue?.() }
    dispatchEvent(event) { this.events.push(event.type); this.onEvent?.(event) }
  }
  const field = new Input({
    tagName: 'INPUT', type: 'text', name: 'code', autocomplete: 'one-time-code',
    maxLength: 6, form, events: [],
  })
  const button = new Element({tagName: 'BUTTON', type: 'submit', innerText: 'Continue', form, disabled: true})
  form.elements.push(field, button)
  const document = {
    title: 'Check your authenticator app',
    body: {innerText: 'Check your authenticator app'},
    querySelectorAll(selector) {
      if (selector === 'input') return [field]
      if (selector === 'button,input[type="submit"]') return [button]
      if (selector.includes('iframe')) return []
      return []
    },
    querySelector: () => null,
  }
  Object.assign(page, {field, form, button, document})
  let time = 100_000
  page.run = (secret = '', code = '') => runInNewContext(source, {
    URL, Event, InputEvent: Event, document, window, location, HTMLInputElement: Input, Date: {now: () => time},
    setTimeout(resolve, delay) { time += delay; page.onPause?.(); resolve() },
  })([location.href, secret, code])
  return page
}

test('fills a stored authenticator code then clicks Continue after it enables', async () => {
  const page = fixture()
  page.field.onEvent = () => { page.button.disabled = false }
  assert.equal(await page.run('', '123456'), 'submitted')
  assert.equal(page.field.value, '123456')
  assert.equal(page.button.clicks, 1)
  assert.equal(page.location.pathname, '/consent')
})

test('clicks Continue when six digits are already present', async () => {
  const page = fixture()
  page.field.value = '654321'
  page.button.disabled = false
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.button.clicks, 1)
})

test('nested Continue label still submits', async () => {
  const page = fixture()
  page.field.value = '111222'
  page.button.disabled = false
  page.button.innerText = 'Continue\nwith authenticator'
  assert.equal(await page.run(), 'submitted')
  assert.equal(page.button.clicks, 1)
})
