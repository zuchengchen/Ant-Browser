import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { pageCall } from './builtinassets/chatgpt-email-setup/pages.js'

const email = 'bound@example.test'
const password = 'SyntheticPassword2!'
const loginURL = 'https://auth.openai.com/log-in/password?state=fixture'

function passwordPage({ url = loginURL, address = email, accountType = 'text', method = 'post', frame = false,
  autocomplete = 'current-password webauthn', action = loginURL, buttonAttributes = {},
  fields = 1, buttons = 1, challenge = false, note = '', alert = '' } = {}) {
  const window = {}
  window.top = frame ? {} : window
  const trace = { inputEvents: [], submitted: 0 }
  const visible = { getBoundingClientRect: () => ({ width: 120, height: 24 }), closest: () => null }
  const account = {
    ...visible, form: null, type: accountType, readOnly: true, value: address,
    labels: [{ innerText: 'Email address' }], getAttribute: () => null, matches: selector => selector === 'input',
  }
  const field = {
    ...visible, type: 'password', name: 'password', autocomplete, value: '',
    getAttribute: () => null, matches: () => false, dispatchEvent: event => trace.inputEvents.push(event.type),
  }
  const submit = {
    ...visible, type: 'submit', name: 'intent', value: 'validate', innerText: 'Continue',
    matches: () => false, getAttribute: name => buttonAttributes[name] || null,
    hasAttribute: name => name in buttonAttributes, formAction: buttonAttributes.formaction,
    formMethod: buttonAttributes.formmethod,
    click: () => { assert.equal(field.value, password); trace.submitted++ },
  }
  const form = {
    action, method, elements: [account, field], contains: node => node === field || node === submit,
    closest: () => ({ innerText: note }), querySelectorAll: () => Array(buttons).fill(submit),
  }
  account.form = field.form = submit.form = form
  const document = {
    title: challenge ? 'Verify you are human' : 'Enter your password',
    body: { innerText: '' }, querySelector: () => null, getElementById: () => null,
    querySelectorAll(selector) {
      if (selector === 'input[type="password"]') return Array(fields).fill(field)
      if (selector === '[role="alert"],[aria-live]' && alert) return [{ ...visible, innerText: alert, getAttribute: () => null }]
      return []
    },
  }
  class Event { constructor(type) { this.type = type } }
  class HTMLInputElement {}
  const call = action => runInNewContext(`(${pageCall})(action, profile)`, {
    action, profile: { email, password }, window, document, location: new URL(url), URL,
    HTMLInputElement, HTMLTextAreaElement: HTMLInputElement, Event, InputEvent: Event, getComputedStyle: () => ({}),
  })
  return { call, trace, field }
}

test('submits the staged password once through the matching first-party login form', () => {
  const { call, trace } = passwordPage({ address: email.toUpperCase() })
  assert.equal(call('submitPendingLoginPassword'), 'submitted')
  assert.equal(call('submitPendingLoginPassword'), 'missing')
  assert.deepEqual(trace, { inputEvents: ['input', 'input', 'change'], submitted: 1 })
})

test('does not enter the staged password on mismatched or unexpected pages or forms', () => {
  for (const options of [
    { url: 'https://auth.openai.com.example.test/log-in/password' },
    { url: 'https://auth.openai.com/create-account/password' },
    { url: 'https://auth.openai.com/mfa-challenge/fixture' },
    { action: 'https://example.test/log-in/password' },
    { action: 'https://auth.openai.com/reset-password/fixture' },
    { buttonAttributes: { formaction: 'https://example.test/log-in/password' } },
    { buttonAttributes: { formtarget: '_blank' } },
    { buttonAttributes: { formmethod: 'get' } },
    { method: 'get' }, { frame: true }, { challenge: true }, { fields: 2 }, { buttons: 2 },
    { address: 'another@example.test' }, { accountType: 'hidden' }, { note: 'another@example.test' },
    { autocomplete: 'new-password' },
  ]) {
    const { call, trace, field } = passwordPage(options)
    assert.equal(call('submitPendingLoginPassword'), 'missing', JSON.stringify(options))
    assert.equal(field.value, '')
    assert.deepEqual(trace, { inputEvents: [], submitted: 0 })
  }
})

test('classifies only definite password rejection on the login page', () => {
  for (const alert of ['Wrong email or password.', 'Incorrect password. Try again.']) {
    assert.equal(passwordPage({ alert }).call('pendingLoginOutcome'), 'rejected')
  }
  assert.equal(passwordPage({ alert: 'Something went wrong.' }).call('pendingLoginOutcome'), 'waiting')
  assert.equal(passwordPage({ url: 'https://chatgpt.com/' }).call('pendingLoginOutcome'), 'unknown')
})
