import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { pageCall } from './builtinassets/chatgpt-email-setup/pages.js'

const security = 'https://chatgpt.com/settings/security'
const legacySecurity = 'https://chatgpt.com/#settings/Security'
const controls = 'button,a,[role="button"]'

function readState({ href = security, text = 'Add password', ariaLabel, dialog = false,
  hiddenAncestor, zeroSize = false, outside = false, fields = 0, action, disabled = false } = {}) {
  let clicks = 0
  const button = {
    isConnected: true, disabled,
    innerText: text,
    getAttribute: name => name === 'aria-label' ? ariaLabel ?? null : null,
    closest: selector => hiddenAncestor && selector.split(',').includes(hiddenAncestor) ? {} : null,
    getBoundingClientRect: () => ({ width: zeroSize ? 0 : 100, height: 24 }),
    click: () => clicks++,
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
  const result = runInNewContext(`(${pageCall})(...args)`, {
    args: action ? ['clickAddPassword', action] : ['securityState'],
    document, location: new URL(href), getComputedStyle: () => ({}),
  })
  assert.equal(clicks, action && result ? 1 : 0)
  return result
}

test('standalone password controls are classified and clicked in their security scope', () => {
  for (const options of [
    {}, { text: '', ariaLabel: 'Add password' }, { href: legacySecurity, dialog: true },
    { text: 'Change password' }, { text: '添加密码' }, { text: '變更密碼' },
  ]) {
    const change = ['Change password', '變更密碼'].includes(options.text)
    const state = readState(options)
    assert.equal(state.canAddPassword, !change)
    assert.equal(state.canChangePassword, change)
    assert.equal(state.hasPassword, change)
    assert.equal(readState({ ...options, action: change ? 'change' : 'add' }), true)
    assert.equal(readState({ ...options, action: change ? 'add' : 'change' }), false)
  }
})

test('unrelated, hidden and out-of-scope controls cannot trigger password actions', () => {
  for (const options of [
    { text: 'Add' }, { disabled: true }, { text: 'Add password manager' }, { zeroSize: true }, { outside: true },
    { hiddenAncestor: '[hidden]' }, { hiddenAncestor: '[inert]' }, { hiddenAncestor: '[aria-hidden="true"]' },
    { href: 'https://chatgpt.com/settings/account' }, { href: 'https://auth.openai.com/settings/security' },
  ]) {
    const state = readState(options)
    assert.equal(readState({ ...options, action: 'add' }), false, JSON.stringify(options))
    assert.equal(state.canAddPassword, false)
    assert.equal(state.canChangePassword, false)
  }
})

test('existing full password rows keep their original classification', () => {
  for (const action of ['Add', 'Change']) {
    const state = readState({ text: 'Password\nManage the password you use to log in\n' + action })
    assert.equal(state.canAddPassword, action === 'Add')
    assert.equal(state.canChangePassword, action === 'Change')
    assert.equal(state.hasPassword, action === 'Change')
  }
})

test('an already open password form keeps precedence over its background button', () => {
  const state = readState({ fields: 2 })
  assert.equal(state.newPasswordForm, true)
  assert.equal(state.canAddPassword, false)
})

function element(tag, attrs, ...content) {
  const children = content.filter(item => typeof item !== 'string')
  const node = {
    tagName: tag.toUpperCase(), children, isConnected: true,
    get id() { return attrs.id || '' },
    get disabled() { return 'disabled' in attrs },
    get innerText() {
      return content.map(item => typeof item === 'string' ? item : item.innerText).filter(Boolean).join('\n')
    },
    get textContent() { return this.innerText },
    get firstElementChild() { return children[0] || null },
    get previousElementSibling() {
      const siblings = this.parentElement?.children || []
      return siblings[siblings.indexOf(this) - 1] || null
    },
    getAttribute: name => attrs[name] ?? null,
    hasAttribute: name => name in attrs,
    setAttribute: (name, value) => { attrs[name] = value },
    getBoundingClientRect: () => ({ width: 120, height: 30 }),
    matches: selector => selector.split(',').some(part => {
      const [type] = /^[\w-]*/.exec(part.trim())
      if (type && type !== tag) return false
      return [...part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, name, value]) =>
        name in attrs && (value === undefined || attrs[name] === value))
    }),
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null },
    contains(other) { return this === other || children.some(child => child.contains(other)) },
    querySelectorAll(selector) {
      return children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null },
    clicks: 0, events: [],
    click() { this.clicks++ },
    dispatchEvent(event) { this.events.push(event.type); this.onEvent?.(event) },
  }
  for (const child of children) child.parentElement = node
  return node
}

function securityPage(...content) {
  const body = element('body', {}, ...content)
  const document = {
    body, readyState: 'complete', visibilityState: 'hidden',
    getElementById: id => body.querySelector(`[id="${id}"]`),
    querySelector: selector => body.querySelector(selector),
    querySelectorAll: selector => body.querySelectorAll(selector),
  }
  const window = {}
  window.top = window
  class PointerEvent { constructor(type) { this.type = type } }
  return (action, arg, href = security) => runInNewContext(`(${pageCall})(...args)`, {
    args: [action, arg], document, location: new URL(href), window, PointerEvent, getComputedStyle: () => ({}),
  })
}

function passwordMenu({ label = 'Change password', owner = 'password-action', extra, description = 'Manage the password you use to log in' } = {}) {
  const trigger = element('button', {
    id: 'password-action', 'aria-label': 'Password actions', 'aria-haspopup': 'menu', 'aria-controls': 'password-menu',
    'aria-expanded': 'false',
  })
  const caption = element('div', {}, element('div', {}, 'Password'), element('div', {}, description))
  const row = element('div', {}, caption, element('div', {}, trigger))
  const option = element('div', { role: 'menuitem' }, label)
  const menu = element('div', { id: 'password-menu', role: 'menu', 'aria-labelledby': owner, 'aria-hidden': 'true' },
    option, ...(extra ? [element('div', { role: 'menuitem' }, extra)] : []))
  trigger.onEvent = event => {
    if (event.type !== 'pointerdown') return
    trigger.setAttribute('aria-expanded', 'true')
    menu.setAttribute('aria-hidden', 'false')
  }
  const page = securityPage(element('main', {}, element('div', {}, row)), menu)
  return { page, trigger, option }
}

test('the password overflow menu determines the action only after its owned option is visible', () => {
  const { page, trigger, option } = passwordMenu()
  const before = page('securityState')
  assert.equal(before.passwordMenu, true)
  assert.equal(before.canAddPassword, false)
  assert.equal(before.canChangePassword, false)
  assert.equal(before.hasPassword, false)
  assert.equal(page('clickAddPassword', 'change'), false)
  assert.equal(page('openPasswordMenu'), true)
  assert.deepEqual(trigger.events, ['pointerdown'])
  const opened = page('securityState')
  assert.equal(opened.canChangePassword, true)
  assert.equal(opened.hasPassword, true)
  assert.equal(page('clickAddPassword', 'add'), false)
  assert.equal(page('clickAddPassword', 'change'), true)
  assert.equal(option.clicks, 1)

  const add = passwordMenu({ label: 'Add password' })
  assert.equal(add.page('openPasswordMenu'), true)
  assert.equal(add.page('securityState').canAddPassword, true)
  assert.equal(add.page('securityState').hasPassword, false)
  assert.equal(add.page('clickAddPassword', 'change'), false)
  assert.equal(add.page('clickAddPassword', 'add'), true)
})

test('unowned or ambiguous password options cannot classify or submit a change', () => {
  for (const options of [{ owner: 'unrelated-trigger' }, { extra: 'Change password' }, { label: 'Change recovery email' }]) {
    const { page, option } = passwordMenu(options)
    assert.equal(page('openPasswordMenu'), true)
    assert.equal(page('securityState').hasPassword, false)
    assert.equal(page('clickAddPassword', 'change'), false)
    assert.equal(option.clicks, 0)
  }
  const unrelated = passwordMenu({ description: 'Manage the email you use to log in' })
  assert.equal(unrelated.page('openPasswordMenu'), false)
  assert.notEqual(unrelated.page('securityState').passwordMenu, true)
  const { page, trigger } = passwordMenu()
  const account = 'https://chatgpt.com/settings/account'
  assert.equal(page('openPasswordMenu', undefined, account), false)
  assert.notEqual(page('securityState', undefined, account).passwordMenu, true)
  assert.deepEqual(trigger.events, [])
})

function authenticatorSettings({ groups = 1, caption = 'Use one-time codes from an authenticator app', switchChecked, loading = false } = {}) {
  const choices = Array.from({ length: groups }, () => switchChecked === undefined
    ? element('button', {}, 'Use an authenticator code')
    : element('button', { role: 'switch', 'aria-checked': String(switchChecked) }))
  const smsSwitch = element('button', { role: 'switch', 'aria-checked': 'true', 'aria-label': 'Text message' })
  const section = element('section', {}, element('h2', {}, 'Multi-factor authentication (MFA)'),
    element('div', { role: 'group', 'aria-label': 'Text message' }, element('p', {}, 'Use text message codes'), smsSwitch),
    ...choices.map(control => element('div', { role: 'group', 'aria-label': 'Use an authenticator code' },
      element('div', {}, 'Use an authenticator code', caption), element('div', {}, control))))
  return { page: securityPage(element('main', {}, loading ? 'Loading security settings…' : '', section)), choices, smsSwitch }
}

test('the modern authenticator control is scoped to its own MFA group', () => {
  const { page, choices, smsSwitch } = authenticatorSettings()
  assert.equal(page('securityState').canEnable2FA, true)
  assert.equal(page('securityState').has2FA, false)
  assert.equal(page('clickMFASwitch'), true)
  assert.equal(choices[0].clicks, 1)
  assert.equal(smsSwitch.clicks, 0)
})

test('the modern authenticator group reports 2FA only when its own switch is checked', () => {
  const { page, choices, smsSwitch } = authenticatorSettings({ switchChecked: false })
  assert.equal(page('securityState').has2FA, false)
  assert.equal(page('securityState').canEnable2FA, true)
  choices[0].setAttribute('aria-checked', 'true')
  assert.equal(page('securityState').has2FA, true)
  assert.equal(page('securityState').canEnable2FA, false)
  assert.equal(page('clickMFASwitch'), false)
  assert.equal(choices[0].clicks, 0)
  assert.equal(smsSwitch.clicks, 0)
})

function linkedAuthenticatorSettings({
  label = 'Authenticator app', description = 'Use one-time codes from an authenticator app',
  heading = 'Multi-factor authentication (MFA)', checked = 'false', loading = false,
  hidden = false, outsideRow = false, duplicate = false, extraSwitch = false,
} = {}) {
  const control = element('button', {
    type: 'button', role: 'switch', 'aria-checked': checked,
    'aria-labelledby': 'authenticator-label', 'aria-describedby': 'authenticator-description',
  })
  const caption = element('div', { id: 'authenticator-description' }, description)
  const authenticator = element('div', { id: 'security-authenticator', ...(hidden && { hidden: '' }) },
    element('div', {}, element('div', { id: 'authenticator-label' }, label), ...(outsideRow ? [] : [caption])),
    element('div', {}, control, ...(extraSwitch ? [element('button', { role: 'switch', 'aria-checked': 'true' })] : [])))
  const smsSwitch = element('button', {
    type: 'button', role: 'switch', 'aria-checked': 'true',
    'aria-labelledby': 'sms-label', 'aria-describedby': 'sms-description',
  })
  const sms = element('div', { id: 'security-text-message' }, element('div', { id: 'sms-label' }, 'Text message'),
    element('div', { id: 'sms-description' }, 'Use text message codes'), smsSwitch)
  const section = element('section', {}, element('h2', {}, heading), sms, authenticator,
    ...(outsideRow ? [caption] : []), ...(duplicate ? [element('div', { id: 'security-authenticator' })] : []))
  return { page: securityPage(element('main', {}, loading ? 'Loading security settings…' : '', section)), control, smsSwitch }
}

test('the authenticator row can be toggled without acting on the adjacent SMS switch', () => {
  const { page, control, smsSwitch } = linkedAuthenticatorSettings()
  assert.equal(page('securityState').canEnable2FA, true)
  assert.equal(page('securityState').has2FA, false)
  assert.equal(page('clickMFASwitch'), true)
  assert.equal(control.clicks, 1)
  assert.equal(smsSwitch.clicks, 0)
  control.setAttribute('aria-checked', 'true')
  assert.equal(page('securityState').canEnable2FA, false)
  assert.equal(page('securityState').has2FA, true)
  assert.equal(page('clickMFASwitch'), false)
  assert.equal(control.clicks, 1)
  assert.equal(smsSwitch.clicks, 0)
})

function authenticatorButtonSettings({
  description = 'Use one-time codes from an authenticator app', describedBy = 'authenticator-description',
  outsideContainer = false, duplicate = false,
} = {}) {
  const control = element('button', { type: 'button', 'aria-describedby': describedBy }, 'Use an authenticator code')
  const otherControl = element('button', { type: 'button', 'aria-describedby': 'authenticator-description' }, 'Use an authenticator code')
  const sms = element('button', { type: 'button', 'aria-describedby': 'sms-description' }, 'Use a text message code')
  const authenticator = element('div', { id: 'security-authenticator', role: 'group', 'aria-label': 'Use an authenticator code' },
    control, ...(duplicate ? [otherControl] : []))
  const smsGroup = element('div', { id: 'security-text-message', role: 'group', 'aria-label': 'Use a text message code' }, sms)
  const caption = element('div', { id: 'authenticator-description' }, description)
  const smsCaption = element('div', { id: 'sms-description' }, 'Use text message codes')
  const section = element('section', {}, element('h2', {}, 'Multi-factor authentication (MFA)'),
    element('div', {}, authenticator, smsGroup, ...(outsideContainer ? [] : [caption]), smsCaption),
    ...(outsideContainer ? [caption] : []))
  return { page: securityPage(element('main', {}, section)), control, otherControl, sms }
}

test('the authenticator entry accepts its linked sibling description and leaves the SMS entry alone', () => {
  const { page, control, sms } = authenticatorButtonSettings()
  assert.equal(page('securityState').canEnable2FA, true)
  assert.equal(page('securityState').has2FA, false)
  assert.equal(page('clickMFASwitch'), true)
  assert.equal(control.clicks, 1)
  assert.equal(sms.clicks, 0)
})

test('the authenticator entry rejects wrong, unowned or ambiguous controls', () => {
  for (const options of [
    { description: 'Use text message codes' }, { describedBy: 'sms-description' },
    { describedBy: 'missing-description' }, { outsideContainer: true }, { duplicate: true },
  ]) {
    const { page, control, otherControl, sms } = authenticatorButtonSettings(options)
    assert.equal(page('securityState').canEnable2FA, false, JSON.stringify(options))
    assert.equal(page('securityState').has2FA, false, JSON.stringify(options))
    assert.equal(page('clickMFASwitch'), false, JSON.stringify(options))
    assert.equal(control.clicks, 0)
    assert.equal(otherControl.clicks, 0)
    assert.equal(sms.clicks, 0)
  }
})

function enabledAuthenticatorSettings({
  label = 'Authenticator app', description = 'Use one-time codes from an authenticator app', status = 'On',
  heading = 'Multi-factor authentication (MFA)', menuLabel = 'Authenticator app actions', expanded = 'false',
  duplicate = false, loading = false,
} = {}) {
  const menu = element('button', {
    type: 'button', 'aria-label': menuLabel, 'aria-haspopup': 'menu', 'aria-expanded': expanded,
  })
  const remove = element('button', {}, 'Remove')
  const authenticator = element('div', { id: 'security-authenticator' },
    element('div', {}, label, description), element('div', {}, status, menu, ...(duplicate ? [remove] : [])))
  const smsMenu = element('button', { 'aria-label': 'Text message actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false' })
  const sms = element('div', { id: 'security-text-message' }, 'Text message', 'On', smsMenu)
  const section = element('section', {}, element('h2', {}, heading), authenticator, sms)
  return { page: securityPage(element('main', {}, loading ? 'Loading security settings…' : '', section)), menu, remove, smsMenu }
}

test('an enabled authenticator with an actions menu is recognized without opening the menu', () => {
  const { page, menu, smsMenu } = enabledAuthenticatorSettings()
  assert.equal(page('securityState').has2FA, true)
  assert.equal(page('securityState').canEnable2FA, false)
  assert.equal(page('clickMFASwitch'), false)
  assert.equal(menu.clicks, 0)
  assert.equal(smsMenu.clicks, 0)
})

test('an authenticator actions menu cannot prove activation without its own explicit On status', () => {
  for (const options of [
    { status: '' }, { status: 'Off' }, { label: 'Text message' }, { description: 'Use text message codes' },
    { heading: 'Security preferences' }, { menuLabel: 'Text message actions' },
    { expanded: 'true' }, { duplicate: true }, { loading: true },
  ]) {
    const { page, menu, remove, smsMenu } = enabledAuthenticatorSettings(options)
    assert.equal(page('securityState').has2FA, false, JSON.stringify(options))
    assert.equal(page('securityState').canEnable2FA, false, JSON.stringify(options))
    assert.equal(page('clickMFASwitch'), false, JSON.stringify(options))
    assert.equal(menu.clicks, 0)
    assert.equal(remove.clicks, 0)
    assert.equal(smsMenu.clicks, 0)
  }
})

test('authenticator row requires linked descriptions, a known switch state and a complete MFA section', () => {
  for (const options of [
    { label: 'Text message' }, { description: 'Use text message codes' }, { heading: 'Security preferences' },
    { checked: 'mixed' }, { loading: true }, { hidden: true }, { outsideRow: true }, { duplicate: true }, { extraSwitch: true },
  ]) {
    const { page, control, smsSwitch } = linkedAuthenticatorSettings(options)
    assert.equal(page('securityState').canEnable2FA, false, JSON.stringify(options))
    assert.equal(page('securityState').has2FA, false, JSON.stringify(options))
    assert.equal(page('clickMFASwitch'), false, JSON.stringify(options))
    assert.equal(control.clicks, 0)
    assert.equal(smsSwitch.clicks, 0)
  }
})

test('ambiguous or loading MFA settings cannot select an authenticator', () => {
  for (const options of [{ groups: 2 }, { caption: 'Use one-time codes from a text message' }, { loading: true }]) {
    const { page, choices, smsSwitch } = authenticatorSettings(options)
    assert.equal(page('securityState').canEnable2FA, false)
    assert.equal(page('securityState').has2FA, false)
    assert.equal(page('clickMFASwitch'), false)
    assert.equal(smsSwitch.clicks, 0)
    assert.ok(choices.every(control => control.clicks === 0))
  }
})

test('the legacy authenticator switch retains both unchecked and checked behavior', () => {
  const control = element('button', { role: 'switch', 'aria-checked': 'false' })
  const page = securityPage(element('main', {}, element('section', {},
    element('h2', {}, 'Authenticator app'), control)))
  assert.equal(page('securityState').canEnable2FA, true)
  assert.equal(page('securityState').has2FA, false)
  assert.equal(page('clickMFASwitch'), true)
  control.setAttribute('aria-checked', 'true')
  assert.equal(page('securityState').canEnable2FA, false)
  assert.equal(page('securityState').has2FA, true)
  assert.equal(page('clickMFASwitch'), false)
  assert.equal(control.clicks, 1)
})

const setupTitle = 'Set up an authenticator app'
const exampleSetupKey = 'JVDSKQ2UNDXFE5ZR'
const setupPage = 'https://auth.openai.com/mfa/setup'

test('an authenticator setup key can be read from the standalone setup page or a dialog', () => {
  const page = securityPage(element('main', {},
    element('h1', {}, setupTitle), element('code', {}, 'JVDS KQ2U NDXF E5ZR')))
  assert.equal(page('read2FASecret', undefined, setupPage), exampleSetupKey)

  const dialog = securityPage(element('div', { role: 'dialog' },
    element('code', {}, exampleSetupKey)))
  assert.equal(dialog('read2FASecret'), exampleSetupKey)
})

test('unrelated headings or conversation content cannot provide an authenticator setup key', () => {
  const legitimateHeading = () => element('h1', {}, setupTitle)
  const key = () => element('code', {}, exampleSetupKey)
  for (const content of [
    [element('h1', {}, 'Account settings'), key()],
    [element('h1', { 'aria-hidden': 'true' }, setupTitle), key()],
    [element('article', { 'data-message-author-role': 'user' }, legitimateHeading(), key())],
    [legitimateHeading(), element('article', { 'data-message-author-role': 'user' }, key())],
  ]) {
    const page = securityPage(element('main', {}, ...content))
    assert.equal(page('read2FASecret', undefined, setupPage), '')
  }
  const page = securityPage(element('main', {}, legitimateHeading(), key()))
  assert.equal(page('read2FASecret', undefined, 'https://auth.openai.com.example.test/mfa/setup'), null)
})
