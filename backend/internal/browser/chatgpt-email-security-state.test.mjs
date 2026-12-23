import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { pageCall } from './builtinassets/chatgpt-email-setup/pages.js'

const security = 'https://chatgpt.com/settings/security'
const legacySecurity = 'https://chatgpt.com/#settings/Security'
const controls = 'button,a,[role="button"]'

function readState({ href = security, text = 'Add password', ariaLabel, dialog = false,
  hiddenAncestor, zeroSize = false, outside = false, fields = 0 } = {}) {
  const button = {
    isConnected: true,
    innerText: text,
    getAttribute: name => name === 'aria-label' ? ariaLabel ?? null : null,
    closest: selector => hiddenAncestor && selector.split(',').includes(hiddenAncestor) ? {} : null,
    getBoundingClientRect: () => ({ width: zeroSize ? 0 : 100, height: 24 }),
    click: () => assert.fail('reading security state must never click a control'),
  }
  const settings = {
    innerText: 'Security and login\n' + (outside ? '' : text),
    getBoundingClientRect: () => ({ width: 480, height: 320 }),
    querySelectorAll: selector => selector === controls && !outside ? [button] : [],
  }
  const document = {
    visibilityState: 'hidden',
    body: { innerText: settings.innerText },
    querySelector: selector => selector === 'main' && !dialog ? settings : null,
    querySelectorAll(selector) {
      if (selector === controls) return [button]
      if (selector === 'input[type="password"]') return Array.from({ length: fields }, () => button)
      if (selector === '[role="dialog"],[role="alertdialog"]' && dialog) return [settings]
      return []
    },
  }
  return runInNewContext(`(${pageCall})('securityState')`, {
    document, location: new URL(href), getComputedStyle: () => ({}),
  })
}

test('standalone Add password requires manual review without enabling password actions', () => {
  for (const options of [
    {}, { text: '', ariaLabel: 'Add password' }, { href: legacySecurity, dialog: true },
    { text: 'Change password' }, { text: '添加密码' }, { text: '變更密碼' },
  ]) {
    const state = readState(options)
    assert.equal(state.manualPassword, true)
    assert.equal(state.canAddPassword, false)
    assert.equal(state.canChangePassword, false)
    assert.equal(state.hasPassword, false)
    assert.equal(state.newPasswordForm, false)
  }
})

test('unrelated, hidden and out-of-scope controls do not prompt for password review', () => {
  for (const options of [
    { text: 'Add' }, { text: 'Add password manager' }, { zeroSize: true }, { outside: true },
    { hiddenAncestor: '[hidden]' }, { hiddenAncestor: '[inert]' }, { hiddenAncestor: '[aria-hidden="true"]' },
    { href: 'https://chatgpt.com/settings/account' }, { href: 'https://auth.openai.com/settings/security' },
  ]) {
    const state = readState(options)
    assert.equal(!!state.manualPassword, false, JSON.stringify(options))
    assert.equal(state.canAddPassword, false)
    assert.equal(state.canChangePassword, false)
  }
})

test('existing full password rows keep their original classification', () => {
  for (const action of ['Add', 'Change']) {
    const state = readState({ text: 'Password\nManage the password you use to log in\n' + action })
    assert.equal(!!state.manualPassword, false)
    assert.equal(state.canAddPassword, action === 'Add')
    assert.equal(state.canChangePassword, action === 'Change')
    assert.equal(state.hasPassword, action === 'Change')
  }
})

test('an already open password form keeps precedence over its background button', () => {
  const state = readState({ fields: 2 })
  assert.equal(state.newPasswordForm, true)
  assert.equal(state.manualPassword, false)
})
