import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./mofa_oauth_retry.js', import.meta.url), 'utf8')
const origin = 'https://auth.openai.com'
const passwordPage = origin + '/log-in/password'
const timeout = 'Oops, an error occurred\nOperation timed out\nTry again'

function control(options = {}) {
  return {
    tagName: 'BUTTON', innerText: 'Try again', clicks: 0,
    checkVisibility() { return !this.hidden },
    closest(selector) { return selector.includes('form') ? this.parentForm ?? null : null },
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()] },
    getBoundingClientRect() { return {x: 10, y: 10, width: 80, height: 24} },
    contains(node) { return node === this },
    click() { this.clicks++ },
    ...options,
  }
}

function page({url = passwordPage, text = timeout, title = '', controls = [], fields = [],
  subframe = false, challenge = false, covered = false, activated = false} = {}) {
  const window = {}
  window.top = subframe ? {} : window
  const document = {
    body: {innerText: text}, title,
    querySelector: selector => challenge && selector.includes('challenges.cloudflare.com') ? {} : null,
    querySelectorAll(selector) {
      if (selector.startsWith('input')) return fields
      if (selector.startsWith('button')) return controls
      if (selector.startsWith('form')) return [...controls, ...fields]
      return []
    },
    elementFromPoint: () => covered ? {} : controls[0],
  }
  const evaluate = runInNewContext(source, {
    URL, window, document, location: new URL(url), navigator: {userActivation: {hasBeenActive: activated}},
  })
  return ({address = url, allowReload = false, transient = false, click = false} = {}) =>
    evaluate([address, allowReload, transient, click])
}

test('probes a password timeout without clicking and clicks its standalone retry once when asked', () => {
  const retry = control()
  const run = page({controls: [retry]})
  assert.equal(run(), 'retry_password')
  assert.equal(retry.clicks, 0)
  assert.equal(run({click: true}), 'retry_password')
  assert.equal(retry.clicks, 1)
})

test('leaves ordinary auth errors, active fields and security challenges for the user', () => {
  for (const options of [
    {text: 'Incorrect password\nTry again'},
    {text: 'Oops, an error occurred\nTry again'},
    {text: 'Oops, an error occurred\nThe operation timed out unexpectedly\nTry again'},
    {fields: [control({tagName: 'INPUT', type: 'password'})]},
    {title: 'Just a moment'},
    {text: timeout + '\nVerify that you are human'},
    {challenge: true},
  ]) {
    const retry = control()
    const run = page({controls: [retry], ...options})
    assert.equal(run({click: true}), false, JSON.stringify(options))
    assert.equal(retry.clicks, 0)
  }
})

test('refuses foreign, deceptive and stale password-page contexts', () => {
  for (const [options, address] of [
    [{url: 'https://auth.openai.com.example.test/log-in/password'}],
    [{url: 'http://auth.openai.com/log-in/password'}],
    [{url: 'https://other@auth.openai.com/log-in/password'}],
    [{url: origin + '/mfa-challenge/example'}],
    [{subframe: true}],
    [{}, passwordPage + '?state=other'],
  ]) {
    const retry = control()
    assert.equal(page({controls: [retry], ...options})({address, click: true}), false)
    assert.equal(retry.clicks, 0)
  }
})

test('refuses form-owned, disabled, obscured and ambiguous retry controls', () => {
  const post = {method: 'post', action: passwordPage}
  for (const {controls, covered} of [
    {controls: [control({form: post})]},
    {controls: [control({parentForm: post})]},
    {controls: [control({disabled: true})]},
    {controls: [control({hidden: true})]},
    {controls: [control({tagName: 'A'})]},
    {controls: [control(), control()]},
    {controls: [control(), control({tagName: 'A'})]},
    {controls: [control()], covered: true},
  ]) {
    assert.equal(page({controls, covered})({click: true}), false)
    assert.ok(controls.every(element => element.clicks === 0))
  }
})

test('allows refresh detection for passive GET loading but yields to active consent', () => {
  const opening = page({url: origin + '/oauth/authorize', text: 'Loading…'})
  assert.equal(opening(), false)
  assert.equal(opening({allowReload: true}), true)
  assert.equal(opening({allowReload: true, click: true}), false)

  const consentURL = origin + '/consent'
  const pending = page({url: consentURL, text: 'Sign in with ChatGPT\nContinue', controls: [control({innerText: 'Continue'})]})
  assert.equal(pending({allowReload: true, transient: true}), false)
  const active = page({url: consentURL, text: 'Loading…', activated: true})
  assert.equal(active({allowReload: true, transient: true}), false)
})
