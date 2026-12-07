import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { extractVerificationCode } from './builtinassets/chatgpt-rebind/inbox.js'
import { authenticatorCode } from './builtinassets/chatgpt-rebind/totp.js'
import { logoutOtherSessions, signInAppCount } from './builtinassets/chatgpt-rebind/pages.js'
import { normalizeRebindMailbox } from './builtinassets/chatgpt-rebind/stage.js'

const assets = new URL('./builtinassets/chatgpt-rebind/', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))

test('manifest hosts ChatGPT and arbitrary inbox pages', () => {
  assert.equal(manifest.name, '换绑 Outlook')
  assert.ok(manifest.host_permissions.includes('https://chatgpt.com/*'))
  assert.ok(manifest.host_permissions.includes('http://*/*'))
  assert.equal(manifest.background.service_worker, 'worker-1.0.1.js')
  assert.equal(manifest.version, '1.0.2')
})

test('rebind mailbox requires an Outlook address and keeps the inbox URL', () => {
  assert.equal(normalizeRebindMailbox({}), null)
  assert.deepEqual(normalizeRebindMailbox({
    outlookEmail: '  Mail@outlook.example.test  ',
    emailCodeURL: 'http://acg-mail-tool.example.test/detail?email=Mail@outlook.example.test',
    gptEmail: 'gpt@icloud.example.test',
    gptPassword: 'secret',
    totpSecret: 'ABCD',
  }), {
    outlookEmail: 'Mail@outlook.example.test',
    emailCodeURL: 'http://acg-mail-tool.example.test/detail?email=Mail@outlook.example.test',
    gptEmail: 'gpt@icloud.example.test',
    gptPassword: 'secret',
    totpSecret: 'ABCD',
  })
})

test('authenticator codes are six digits', async () => {
  const code = await authenticatorCode('gezdgnbvgy3tqojqgezdgnbvgy3tqojq', 1_700_000_000_000)
  assert.equal(code.value.length, 6)
  assert.match(code.value, /^\d{6}$/)
})

test('inbox parser prefers OpenAI mail and keeps the last six-digit code', () => {
  const page = [
    'Welcome to the inbox',
    'Promo 111111',
    '',
    'From: noreply@openai.com',
    'Your ChatGPT code is 482917',
    'If you did not request 000000 ignore this',
  ].join('\n')
  assert.equal(extractVerificationCode(page), '482917')
  assert.equal(extractVerificationCode('From: noreply@tm.openai.com\nYour ChatGPT code is 899761\n'), '899761')
  assert.equal(extractVerificationCode('no codes here'), '')
})

test('session logout skips the current device', () => {
  const clicks = []
  const row = (text, label = 'Log out') => {
    const button = {
      innerText: label,
      getBoundingClientRect: () => ({ width: 40, height: 16 }),
      click() { clicks.push(text) },
    }
    button.closest = () => ({ innerText: text })
    return button
  }
  const buttons = [
    row('ChatGPT Web\nComputer · linux\nCurrent session\nLog out'),
    row('ChatGPT Web\nComputer · windows\nDurham, NC\nLog out'),
    row('Log out of all sessions\nLog out all', 'Log out all'),
  ]
  globalThis.document = {
    querySelector: () => ({ querySelectorAll: sel => sel === 'button' ? buttons : [] }),
    querySelectorAll: () => buttons,
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  const result = logoutOtherSessions()
  assert.equal(result.loggedOut, 1)
  assert.deepEqual(clicks, ['ChatGPT Web\nComputer · windows\nDurham, NC\nLog out'])
  delete globalThis.document
  delete globalThis.getComputedStyle
})

test('sign-in app count reads the trailing number on the long ChatGPT row', () => {
  const button = {
    innerText: 'Sign in with ChatGPT\nReview other apps and sites you’ve signed in to with ChatGPT, and manage what they can access\n0',
    getAttribute: name => name === 'aria-label' ? '' : null,
    getBoundingClientRect: () => ({ width: 40, height: 16 }),
  }
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: sel => sel.includes('button') ? [button] : [],
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  assert.equal(signInAppCount(), 0)
  delete globalThis.document
  delete globalThis.getComputedStyle
})
