import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { extractVerificationCode } from './builtinassets/chatgpt-rebind/inbox.js'
import { authenticatorCode } from './builtinassets/chatgpt-rebind/totp.js'
import { logoutOtherSessions, pageCall, signInAppCount } from './builtinassets/chatgpt-rebind/pages.js'
import {
  clearChatGPTRebind, normalizeRebindMailbox, rebindKey, rebindOutlookEmailKey, rebindStatusKey, stageChatGPTRebindOutlookEmail, withRebindTask,
} from './builtinassets/chatgpt-rebind/stage.js'
import { registerChatGPTRebindWorker } from './builtinassets/chatgpt-rebind/toolbar.js'
import {
  runChatGPTRebind, syncMailboxToKeyPouch, isChatGPTRebindTab, isDisposableRebindURL, isLoginGPTPickerURL, loginEmailsForRebind, receiptEmailAction, rebindLoginAssistAction, steps, verificationEmailTarget, waitForReceiptEmailAction,
} from './builtinassets/chatgpt-rebind/run.js'

const assets = new URL('./builtinassets/chatgpt-rebind/', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))

test('manifest hosts ChatGPT and arbitrary inbox pages', () => {
  assert.equal(manifest.name, '换绑 Outlook')
  assert.ok(manifest.host_permissions.includes('https://chatgpt.com/*'))
  assert.ok(manifest.host_permissions.includes('http://*/*'))
  assert.equal(manifest.background.service_worker, 'worker-1.0.39.js')
  assert.equal(manifest.version, '1.0.39')
  assert.ok(manifest.permissions.includes('tabs'))
  assert.ok(manifest.permissions.includes('offscreen'))
})

test('logged-out rebind tries the original GPT email then Outlook if OpenAI treats it as signup', async () => {
  const source = await readFile(new URL('run.js', assets), 'utf8')
  assert.match(source, /loginEmailsForRebind/)
  assert.match(source, /SignupLoginError/)
  assert.match(source, /当成新注册，改用/)
  assert.match(source, /signupTabForEmail/)
  assert.match(source, /closeSignupAndLoginTabs/)
  assert.match(source, /closeLoginGPTPickerTabs/)
  assert.match(source, /finishLoginTabs/)
  assert.match(source, /step !== 'relogin' && await signupTabForEmail/)
  assert.match(source, /登录尚未完成，正在再次通过「登录 GPT」登录/)
  assert.match(source, /登录验证码发到原邮箱，正在改用密码登录/)
  assert.match(source, /openPasswordLogin/)
  assert.match(source, /switchVisibleInboxToPassword/)
  assert.match(source, /rebindLoginAssistAction/)
  assert.match(source, /!await findLoggedInTab\(\)/)
  assert.match(source, /kind === 'totp' \|\| kind === 'totp-wait'/)
  assert.match(source, /submitVerificationCode/)
  assert.deepEqual(loginEmailsForRebind({
    gptEmail: 'old@icloud.example.test',
    outlookEmail: 'new@outlook.example.test',
  }), ['old@icloud.example.test', 'new@outlook.example.test'])
  assert.deepEqual(loginEmailsForRebind({
    gptEmail: 'same@outlook.example.test',
    outlookEmail: 'Same@outlook.example.test',
  }), ['same@outlook.example.test'])
})

test('login assist leaves password and totp to 登录 GPT while its picker is open', () => {
  assert.equal(rebindLoginAssistAction('email-code', true), 'openPasswordLogin')
  assert.equal(rebindLoginAssistAction('email-code', false), 'openPasswordLogin')
  assert.equal(rebindLoginAssistAction('password', true), '')
  assert.equal(rebindLoginAssistAction('totp', true), '')
  assert.equal(rebindLoginAssistAction('error', true), '')
  assert.equal(rebindLoginAssistAction('password', false), 'submitPassword')
  assert.equal(rebindLoginAssistAction('totp', false), 'submitTotp')
  assert.equal(rebindLoginAssistAction('error', false), 'clickTryAgain')
  assert.equal(rebindLoginAssistAction('totp-wait', false), '')
})

test('login GPT picker pages are the accounts tab, not ChatGPT itself', () => {
  assert.equal(isLoginGPTPickerURL('chrome-extension://bhejekdbkkhikmkocgglbbaiakpdcife/accounts.html'), true)
  assert.equal(isLoginGPTPickerURL('chrome-extension://bhejekdbkkhikmkocgglbbaiakpdcife/accounts.html#keypouch-login'), true)
  assert.equal(isLoginGPTPickerURL('chrome-extension://bhejekdbkkhikmkocgglbbaiakpdcife/accounts.html?keypouch-login=1'), true)
  assert.equal(isLoginGPTPickerURL('https://chatgpt.com/'), false)
  assert.equal(isLoginGPTPickerURL('https://chatgpt.com/settings/account'), false)
})

test('verification email target prefers Outlook inbox codes and original-account password login', () => {
  const mailbox = {
    gptEmail: 'postal50.showman+a@icloud.com',
    outlookEmail: 'postal50.showman+a@outlook.com',
  }
  assert.equal(verificationEmailTarget(
    'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nOR',
    mailbox,
  ), 'gpt')
  assert.equal(verificationEmailTarget(
    'Enter the 6-digit code we just sent to postal50.showman+a@outlook.com',
    mailbox,
  ), 'outlook')
  assert.equal(verificationEmailTarget('Check your inbox', mailbox), '')
})

test('chatgpt.com inbox popup is email-code even when a hidden dialog comes first', () => {
  const hidden = {
    innerText: 'Clear current chat? To start a new chat, your current conversation will be discarded.',
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    getAttribute: () => '',
    querySelector: () => null,
  }
  const inbox = {
    innerText: 'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nContinue\nOR\nContinue with password',
    getBoundingClientRect: () => ({ width: 320, height: 480 }),
    getAttribute: () => '',
    querySelector: sel => sel.includes('code') ? { name: 'code', autocomplete: 'one-time-code' } : null,
  }
  const code = { name: 'code', autocomplete: 'one-time-code' }
  globalThis.location = { pathname: '/', href: 'https://chatgpt.com/', origin: 'https://chatgpt.com' }
  globalThis.document = {
    body: { innerText: hidden.innerText + '\n' + inbox.innerText },
    querySelector: sel => sel === '[role="dialog"]' ? hidden : sel.includes('input[type="password"]') ? null : sel.includes('code') ? code : null,
    querySelectorAll: sel => {
      if (sel.includes('[role="dialog"]')) return [hidden, inbox]
      if (sel.includes('input[type="password"]')) return []
      if (sel.includes('code') || sel.includes('one-time-code')) return [code]
      return []
    },
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  assert.equal(pageCall('authPageKind'), 'email-code')
  delete globalThis.document
  delete globalThis.location
  delete globalThis.getComputedStyle
})

test('chatgpt.com inbox popup clicks Continue with password and can open the password page', () => {
  const assigns = []
  const clicks = []
  const box = {
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    getAttribute: () => '',
  }
  const password = {
    ...box, innerText: 'Continue\nwith password',
    getAttribute: name => name === 'aria-label' ? 'Continue with password' : '',
    click() { clicks.push('password') },
  }
  const dialog = {
    ...box,
    innerText: 'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nCode\nOR\nContinue with password',
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  globalThis.location = {
    pathname: '/',
    href: 'https://chatgpt.com/',
    origin: 'https://chatgpt.com',
    assign(href) { assigns.push(href) },
  }
  globalThis.document = {
    body: { innerText: dialog.innerText },
    querySelector: sel => sel === '[role="dialog"]' ? dialog : sel.includes('input[type="password"]') ? null : null,
    querySelectorAll: sel => sel.includes('input[type="password"]') ? [] : sel.includes('button') ? [password] : [],
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  assert.equal(pageCall('authPageKind'), 'email-code')
  assert.equal(pageCall('continueAuthPassword'), 'continued')
  assert.deepEqual(clicks, ['password'])
  assert.equal(password.formNoValidate, true)
  globalThis.document.querySelectorAll = sel => sel.includes('input[type="password"]') ? [] : sel.includes('button') ? [] : []
  assert.equal(pageCall('openPasswordLogin'), 'navigated')
  assert.equal(assigns[0], 'https://auth.openai.com/log-in/password')
  delete globalThis.document
  delete globalThis.location
  delete globalThis.getComputedStyle
})

test('identity inbox pages switch to password login instead of the email-code Continue', () => {
  globalThis.location = {
    pathname: '/email-verification',
    href: 'https://auth.openai.com/email-verification?auth_page=fixture',
    origin: 'https://auth.openai.com',
  }
  const clicks = []
  const box = {
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    getAttribute: () => '',
  }
  const codeContinue = {
    ...box, innerText: 'Continue', name: 'intent', value: 'verify',
    click() { clicks.push('code') },
  }
  const password = {
    ...box, innerText: 'Continue\nwith password', name: 'intent', value: 'password',
    getAttribute: name => name === 'aria-label' ? 'Continue with password' : '',
    click() { clicks.push('password') },
  }
  globalThis.document = {
    body: { innerText: 'Check your inbox\nEnter the verification code we just sent to postal50.showman+a@icloud.com\nCode\nOR' },
    querySelector: sel => sel.includes('input[type="password"]') ? null : sel.includes('code') ? {} : null,
    querySelectorAll: sel => sel.includes('input[type="password"]') ? [] : sel.includes('button') ? [codeContinue, password] : [],
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  assert.equal(pageCall('authPageKind'), 'email-code')
  assert.equal(pageCall('continueAuthPassword'), 'continued')
  assert.deepEqual(clicks, ['password'])
  delete globalThis.document
  delete globalThis.location
  delete globalThis.getComputedStyle
})

test('OpenAI create-your-account copy is a signup page, not a change-email code form', () => {
  globalThis.location = { pathname: '/email-verification', href: 'https://auth.openai.com/email-verification' }
  globalThis.document = {
    body: { innerText: 'Enter the verification code we just sent to old@icloud.example.test to create your account' },
    documentElement: { innerText: '' },
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  assert.equal(pageCall('authSignupState'), 'signup')
  assert.equal(pageCall('pageMentionsEmail', 'old@icloud.example.test'), true)
  assert.equal(pageCall('pageMentionsEmail', 'new@outlook.example.test'), false)
  globalThis.document.body.innerText = 'Verify email\nEnter the 6-digit code we just sent to new@outlook.example.test'
  assert.equal(pageCall('authSignupState'), '')
  delete globalThis.document
  delete globalThis.location
})

test('rebind checks login first, syncs KeyPouch after verification, then signs in with Outlook', () => {
  assert.deepEqual(steps.map(([id, label]) => [id, label]), [
    ['login', '检查并登录 GPT 账号'],
    ['account', '修改 ChatGPT 账号邮箱'],
    ['verify', '到接码地址读取验证码'],
    ['sync', '保存本机账号名和实例名'],
    ['relogin', '登录 GPT 账号'],
    ['billing', '修改收据邮箱和账单邮箱'],
    ['sessions', '退出其他登录会话'],
    ['apps', '清空 Sign in with ChatGPT'],
  ])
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
    site: '',
    recordId: 0,
    accountName: '',
  })
})

const panelURL = 'chrome-extension://fixture/panel.html'
const flushEvents = () => new Promise(resolve => setImmediate(resolve))

test('open panel follows the current address; session changes never start a stale toolbar request', async t => {
  const elements = new Map()
  const fakeDocument = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener() {}, replaceChildren() {} })
      return elements.get(id)
    },
    createElement: () => ({ dataset: {} }),
  }
  const oldEmail = 'previous@outlook.example'
  const email = 'current@outlook.example'
  const stored = {
    [rebindStatusKey]: { mailbox: { outlookEmail: oldEmail }, status: { step: 'verify', message: '旧进度' } },
  }
  let notify
  const messages = []
  const writes = []
  const location = new URL(panelURL + '#run')
  const fixture = {
    document: fakeDocument,
    location,
    history: { replaceState(_state, _unused, url) { location.href = url } },
    window: { addEventListener() {} },
    chrome: {
      storage: { session: {
        get: async () => ({ ...stored }),
        set: async values => {
          writes.push(values)
          Object.assign(stored, values)
          notify(Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }])))
        },
        onChanged: { addListener(callback) { notify = callback } },
        remove: async keys => { for (const key of keys) delete stored[key] },
      } },
      runtime: {
        id: 'fixture',
        getURL: path => 'chrome-extension://fixture/' + path,
        sendMessage: async message => { messages.push(message) },
      },
    },
  }
  fixture.window.top = fixture.window
  let owner
  const context = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: {
      query: async () => ({ held: owner ? [{ name: rebindKey, mode: 'exclusive' }] : [] }),
      request: async (name, options, callback) => {
        assert.equal(name, rebindKey)
        if (owner && options.mode === 'shared') { await owner.promise; return callback({}) }
        if (owner) return callback(null)
        const done = Promise.withResolvers()
        owner = done
        try { return await callback({}) } finally { owner = undefined; done.resolve() }
      },
    } },
  })
  t.after(() => Object.defineProperty(globalThis, 'navigator', { configurable: true, value: context }))
  Object.assign(globalThis, fixture)
  t.after(() => { for (const key of Object.keys(fixture)) delete globalThis[key] })
  await import('./builtinassets/chatgpt-rebind/panel.js')
  await flushEvents()

  const mailbox = elements.get('mailbox')
  const start = elements.get('start')
  const manual = elements.get('account-settings')
  const status = elements.get('status')
  assert.equal(mailbox.textContent, '未同步 Outlook 邮箱')
  assert.match(status.textContent, /KeyPouch.*「创建并打开」/)
  assert.equal(start.hidden, true)
  assert.equal(manual.hidden, true)
  assert.equal(location.hash, '')

  location.hash = '#run'
  stored[rebindOutlookEmailKey] = email
  notify({ [rebindOutlookEmailKey]: { newValue: email } })
  await flushEvents()
  assert.equal(mailbox.textContent, 'Outlook 邮箱 ' + email)
  assert.equal(start.hidden, true)
  assert.equal(start.disabled, true)
  assert.equal(manual.hidden, false)
  assert.match(status.textContent, /手动换绑/)
  const panelHTML = await readFile(new URL('panel.html', assets), 'utf8')
  assert.match(panelHTML, /<a [^>]*href="https:\/\/chatgpt\.com\/settings\/account"[^>]*>打开 ChatGPT 账号设置<\/a>/)
  assert.match(panelHTML, /id="version"/)

  for (const address of [oldEmail, email.toUpperCase()]) {
    stored[rebindKey] = { outlookEmail: address }
    notify({ [rebindKey]: { newValue: stored[rebindKey] } })
    await flushEvents()
    assert.equal(start.hidden, address === oldEmail)
    assert.equal(manual.hidden, address === email.toUpperCase())
    assert.doesNotMatch(status.textContent, /旧进度/)
  }
  const finish = Promise.withResolvers()
  const task = withRebindTask(() => finish.promise)
  assert.equal(await withRebindTask(() => assert.fail('concurrent rebind began')), false)
  stored[rebindStatusKey] = { outlookEmail: email, status: { step: 'verify', message: '当前进度', tabId: 12 } }
  notify({ [rebindStatusKey]: { newValue: stored[rebindStatusKey] } })
  await flushEvents()
  assert.equal(status.textContent, '当前进度')
  assert.equal(start.hidden, true)
  finish.resolve()
  await task
  await flushEvents()
  assert.match(status.textContent, /上次换绑已中断/)
  assert.equal(start.hidden, false)
  assert.equal(elements.get('show-chatgpt').hidden, false)
  assert.deepEqual(messages, [])

  assert.equal(await stageChatGPTRebindOutlookEmail('invalid'), false)
  location.pathname = '/panel.html.bak'
  assert.equal(await stageChatGPTRebindOutlookEmail(email), false)
  location.href = panelURL
  fixture.window.top = {}
  assert.equal(await stageChatGPTRebindOutlookEmail(email), false)
  fixture.window.top = fixture.window
  stored[rebindKey] = { outlookEmail: oldEmail }
  assert.ok(await stageChatGPTRebindOutlookEmail('  ' + email + '  '))
  const displayOnly = { [rebindOutlookEmailKey]: email, [rebindKey]: null, [rebindStatusKey]: null }
  assert.deepEqual(writes, [displayOnly])
  assert.deepEqual(stored, displayOnly)
  await flushEvents()
  assert.equal(mailbox.textContent, 'Outlook 邮箱 ' + email)
  assert.equal(start.hidden, true)
  assert.equal(manual.hidden, false)
  assert.match(status.textContent, /手动换绑/)
  assert.deepEqual(messages, [])

  assert.ok(await clearChatGPTRebind())
  assert.deepEqual(stored, {})
  notify({ [rebindOutlookEmailKey]: { oldValue: email } })
  await flushEvents()
  assert.equal(mailbox.textContent, '未同步 Outlook 邮箱')
  assert.equal(manual.hidden, true)
  assert.equal(start.hidden, true)
})

test('display email keeps a matching executable mailbox and clears a different one', async t => {
  const email = 'current@outlook.example'
  const mailbox = { outlookEmail: email, emailCodeURL: 'https://mail.example.test/code' }
  const stored = {
    [rebindKey]: mailbox,
    [rebindOutlookEmailKey]: email,
    [rebindStatusKey]: { outlookEmail: email, status: { step: 'verify' } },
  }
  const writes = []
  const fixture = {
    window: { top: null },
    location: new URL(panelURL),
    chrome: {
      storage: { session: {
        get: async () => ({ ...stored }),
        set: async values => { writes.push({ ...values }); Object.assign(stored, values) },
      } },
      runtime: { id: 'fixture', getURL: path => 'chrome-extension://fixture/' + path },
    },
  }
  fixture.window.top = fixture.window
  const previous = {}
  for (const key of Object.keys(fixture)) {
    previous[key] = globalThis[key]
    globalThis[key] = fixture[key]
  }
  t.after(() => {
    for (const key of Object.keys(fixture)) {
      if (previous[key] === undefined) delete globalThis[key]
      else globalThis[key] = previous[key]
    }
  })
  assert.ok(await stageChatGPTRebindOutlookEmail('  ' + email + '  '))
  assert.equal(stored[rebindKey], mailbox)
  assert.equal(stored[rebindStatusKey], null)
  assert.deepEqual(writes, [{ [rebindOutlookEmailKey]: email, [rebindStatusKey]: null }])
  assert.ok(await stageChatGPTRebindOutlookEmail('other@outlook.example'))
  assert.equal(stored[rebindKey], null)
  assert.equal(stored[rebindOutlookEmailKey], 'other@outlook.example')
})

test('toolbar click can be claimed once only when its mailbox was already prepared', async () => {
  const email = 'current@outlook.example'
  const stored = { [rebindOutlookEmailKey]: email }
  let click, receive, openedURL, opened
  const runtime = {
    id: 'fixture', getURL: page => 'chrome-extension://fixture/' + page,
    onMessage: { addListener(callback) { receive = callback } },
  }
  registerChatGPTRebindWorker({
    runtime,
    action: { onClicked: { addListener(callback) { click = callback } } },
    storage: { session: { get: async () => ({ ...stored }) } },
    tabs: {
      query: async () => [],
      create: async details => { openedURL = new URL(details.url); opened = details },
      update: async (id, details) => { openedURL = new URL(details.url); opened = { id, ...details } },
    },
  })
  click({ windowId: 7, incognito: false })
  await flushEvents()
  assert.equal(openedURL.href, panelURL)
  assert.equal(opened.active, false)

  // Older prepared profiles have only the original session key.
  delete stored[rebindOutlookEmailKey]
  stored[rebindKey] = { outlookEmail: email }
  click({ id: 11, windowId: 7, incognito: false })
  await flushEvents()
  assert.match(openedURL.hash, /^#run=.+/)
  const token = openedURL.hash.slice('#run='.length)
  const message = { type: 'chatgpt-rebind-claim-click', token }
  function claim(windowId, claimMessage = message) {
    let reply
    receive(claimMessage, { id: runtime.id, frameId: 0, url: panelURL, tab: { windowId } }, answer => { reply = answer })
    return reply
  }
  assert.equal(claim(8), undefined)
  assert.equal(claim(7, { ...message, token: 'previous-session' }), undefined)
  assert.deepEqual(claim(7), { email })
  assert.equal(claim(7), undefined)
})

test('a prepared toolbar click opens the progress panel without activating it', async () => {
  const email = 'current@outlook.example'
  const stored = { [rebindKey]: { outlookEmail: email } }
  let click, createdTab
  const runtime = {
    id: 'fixture', getURL: page => 'chrome-extension://fixture/' + page,
    onMessage: { addListener() {} },
  }
  registerChatGPTRebindWorker({
    runtime,
    action: { onClicked: { addListener(callback) { click = callback } } },
    storage: { session: { get: async () => ({ ...stored }) } },
    tabs: { query: async () => [], create: async details => { createdTab = details } },
  })
  click({ id: 42, windowId: 7, incognito: false, url: 'https://chatgpt.com/' })
  await flushEvents()
  assert.equal(createdTab.active, false)
  assert.match(createdTab.url, /^chrome-extension:\/\/fixture\/panel\.html#run=/)
})

test('explicit rebind progress focuses only its current task tab in the same window', async () => {
  let receive
  const picker = 'chrome-extension://bhejekdbkkhikmkocgglbbaiakpdcife/accounts.html#rebind'
  const tabs = new Map([
    [18, { id: 18, windowId: 7, incognito: false, url: picker }],
    [19, { id: 19, windowId: 7, incognito: false, url: 'https://chatgpt.com/' }],
  ])
  const focused = []
  registerChatGPTRebindWorker({
    runtime: {
      id: 'fixture', getURL: name => 'chrome-extension://fixture/' + name,
      onMessage: { addListener(listener) { receive = listener } },
    },
    action: { onClicked: { addListener() {} } },
    storage: { session: { get: async () => ({ [rebindStatusKey]: { status: { tabId: 18 } } }) } },
    tabs: { get: async id => tabs.get(id), update: async (id, options) => focused.push([id, options]) },
  })
  const show = (tabId, windowId) => new Promise(resolve => {
    const sender = { id: 'fixture', url: panelURL, frameId: 0, tab: { windowId } }
    assert.equal(receive({ type: 'chatgpt-rebind-focus', tabId }, sender, resolve), true)
  })
  assert.equal(await show(19, 7), false)
  assert.equal(await show(18, 8), false)
  assert.equal(await show(18, 7), true)
  assert.deepEqual(focused, [[18, { active: true }]])
})

test('the prepared toolbar leaves the current blank tab unchanged', async () => {
  const email = 'current@outlook.example'
  const stored = { [rebindKey]: { outlookEmail: email } }
  let click, createdTab, updated
  const runtime = {
    id: 'fixture', getURL: page => 'chrome-extension://fixture/' + page,
    getManifest: () => ({ version: '1.0.27' }),
    onMessage: { addListener() {} },
  }
  let title
  registerChatGPTRebindWorker({
    runtime,
    action: {
      onClicked: { addListener(callback) { click = callback } },
      setTitle: details => { title = details.title },
    },
    storage: { session: { get: async () => ({ ...stored }) } },
    tabs: {
      query: async details => details?.url ? [] : [{ id: 9, url: 'about:blank', active: true }],
      create: async details => { createdTab = details },
      update: async (id, details) => { updated = { id, ...details } },
    },
  })
  assert.equal(title, '换绑 Outlook 1.0.27')
  click({ id: 9, windowId: 7, incognito: false, url: 'about:blank' })
  await flushEvents()
  assert.equal(updated, undefined)
  assert.equal(createdTab.active, false)
  assert.match(createdTab.url, /^chrome-extension:\/\/fixture\/panel\.html#run=/)
})

test('an unsynced toolbar click opens the panel behind the current tab', async () => {
  let click, createdTab, updated
  registerChatGPTRebindWorker({
    runtime: { id: 'fixture', getURL: page => 'chrome-extension://fixture/' + page, onMessage: { addListener() {} } },
    action: { onClicked: { addListener(callback) { click = callback } } },
    storage: { session: { get: async () => ({}) } },
    tabs: {
      query: async () => [],
      create: async details => { createdTab = details },
      update: async (id, details) => { updated = { id, ...details } },
    },
  })
  click({ id: 9, windowId: 7, incognito: false, url: 'about:blank' })
  await flushEvents()
  assert.equal(updated, undefined)
  assert.deepEqual(createdTab, { active: false, url: panelURL, windowId: 7 })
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

test('verify-email dialog is a code form even with a single 6-digit input', () => {
  const input = {
    type: 'text', name: 'verification_code', autocomplete: 'one-time-code',
    inputMode: 'numeric', maxLength: 6, value: '',
    getBoundingClientRect: () => ({ width: 120, height: 16 }),
  }
  const verify = {
    innerText: 'Verify',
    getAttribute: () => '',
    getBoundingClientRect: () => ({ width: 40, height: 16 }),
    disabled: false,
  }
  const dialog = {
    innerText: 'Verify email\nEnter the 6-digit code we just sent to mail@outlook.example\nVerification code\nVerify',
    querySelector: sel => sel.includes('verification_code') || sel.includes('one-time-code') ? input : null,
    querySelectorAll: sel => sel.includes('input') ? [input] : sel.includes('button') ? [verify] : [],
  }
  globalThis.document = {
    querySelector: sel => sel === '[role="dialog"]' ? dialog : null,
    querySelectorAll: () => [verify],
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  assert.equal(pageCall('verificationState'), 'code')
  delete globalThis.document
  delete globalThis.getComputedStyle
})

function visibleNode(extra = {}) {
  return {
    innerText: '',
    getAttribute: () => '',
    getBoundingClientRect: () => ({ width: 40, height: 16 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    click() {},
    ...extra,
  }
}

function installPageDocument(t, { mainText = '', dialog = null, buttons = [], getElementById = () => null, headings = [] } = {}) {
  const main = { innerText: mainText }
  globalThis.document = {
    getElementById,
    querySelector: sel => {
      if (sel === 'main') return main
      if (sel === '[role="dialog"]') return dialog
      return null
    },
    querySelectorAll: sel => {
      if (sel === '[role="dialog"]') return dialog ? [dialog] : []
      if (sel === 'div,h2,h3') return headings
      if (sel.includes('button') || sel.includes('[role="button"]')) return buttons
      return []
    },
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  t.after(() => {
    delete globalThis.document
    delete globalThis.getComputedStyle
  })
}

test('receipt email state skips when billing page has no future-receipts control', t => {
  installPageDocument(t, {
    mainText: 'Billing\nBilling information\nName\nBilling email\nold@icloud.example.test\n',
    headings: [visibleNode({ innerText: 'Billing information' })],
    buttons: [visibleNode({ innerText: 'Edit' })],
  })
  const state = pageCall('receiptEmailState', 'gillicepodaras6440@outlook.com')
  assert.equal(state.canEdit, false)
  assert.equal(state.pageReady, true)
  assert.equal(receiptEmailAction(state), 'skip')
})

test('receipt email state edits when the future-receipts switch is present', t => {
  const toggle = visibleNode({
    getAttribute: name => name === 'aria-checked' ? 'false' : name === 'role' ? 'switch' : '',
  })
  const row = visibleNode({
    innerText: 'Email future receipts',
    querySelector: sel => sel.includes('switch') ? toggle : null,
  })
  installPageDocument(t, {
    mainText: 'Billing\nEmail future receipts\nGet receipts sent to a work email\n',
    getElementById: id => id === 'billing-email-future-receipts' ? row : null,
  })
  const state = pageCall('receiptEmailState', 'gillicepodaras6440@outlook.com')
  assert.equal(state.canEdit, true)
  assert.equal(state.enabled, false)
  assert.equal(receiptEmailAction(state), 'edit')
})

test('receipt email action keeps an already matching enabled work email', () => {
  assert.equal(receiptEmailAction({ canEdit: true, matches: true, enabled: true, pageReady: true }), 'keep')
  assert.equal(receiptEmailAction({ canEdit: false, pageReady: false }), 'wait')
  assert.equal(receiptEmailAction(null), 'wait')
})

test('receipt email wait skips a ready billing page that never grows an editor', async () => {
  let now = 0
  const result = await waitForReceiptEmailAction(
    async () => ({ canEdit: false, pageReady: true, matches: false, enabled: false }),
    { now: () => now, sleep: async ms => { now += ms }, timeout: 12000, settle: 2500 },
  )
  assert.equal(result.action, 'skip')
  assert.equal(now, 2800)
})

test('receipt email wait edits if the control appears during the skip settle', async () => {
  let now = 0
  const result = await waitForReceiptEmailAction(
    async () => now < 800
      ? { canEdit: false, pageReady: true, matches: false, enabled: false }
      : { canEdit: true, pageReady: true, matches: false, enabled: false },
    { now: () => now, sleep: async ms => { now += ms }, timeout: 12000, settle: 2500 },
  )
  assert.equal(result.action, 'edit')
})

test('receipt email wait skips after timeout when the billing panel never loads an editor', async () => {
  let now = 0
  const result = await waitForReceiptEmailAction(
    async () => ({ canEdit: false, pageReady: false }),
    { now: () => now, sleep: async ms => { now += ms }, timeout: 1200, settle: 2500 },
  )
  assert.equal(result.action, 'skip')
})

test('rebind skips Email future receipts when the billing page has no editor', async () => {
  const source = await readFile(new URL('run.js', assets), 'utf8')
  assert.match(source, /waitForReceiptEmailAction/)
  assert.match(source, /账单页没有收据邮箱修改入口，跳过收据邮箱/)
  assert.doesNotMatch(source, /账单页没有 Email future receipts 开关/)
})

test('billing dialog is ready when the email field and Save submit button exist', () => {
  const input = {
    type: 'email', name: 'billing-email',
    getBoundingClientRect: () => ({ width: 200, height: 16 }),
  }
  const save = {
    tagName: 'BUTTON', type: 'submit', innerText: 'Save', disabled: false,
    getAttribute: name => name === 'type' ? 'submit' : name === 'aria-label' ? '' : null,
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
  }
  const dialog = {
    innerText: 'Edit billing information\nBilling email\nSave\nClose dialog',
    getBoundingClientRect: () => ({ width: 480, height: 240 }),
    querySelector: sel => sel.includes('billing-email') || sel.includes('type="email"') ? input : sel.includes('type="submit"') ? save : null,
    querySelectorAll: sel => sel.includes('button') ? [save] : sel.includes('input') ? [input] : [save],
  }
  globalThis.document = {
    querySelector: sel => sel === '[role="dialog"]' ? dialog : null,
    querySelectorAll: sel => sel === '[role="dialog"]' ? [dialog] : sel.includes('button') ? [save] : [],
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  assert.equal(pageCall('billingDialogReady'), true)
  delete globalThis.document
  delete globalThis.getComputedStyle
})

test('rebind automation does not activate tabs or focus the window', async () => {
  const source = await readFile(new URL('run.js', assets), 'utf8')
  assert.doesNotMatch(source, /active:\s*true/)
  assert.doesNotMatch(source, /windows\.update/)
})

test('disposable rebind tabs include inbox, auth, and leftover login pages', () => {
  const inbox = 'http://acg-mail-tool.example.test/detail?email=a@outlook.example'
  assert.equal(isDisposableRebindURL('https://auth.openai.com/log-in/password', inbox), true)
  assert.equal(isDisposableRebindURL('https://chatgpt.com/auth/login?next=%2Fsettings%2Faccount', inbox), true)
  assert.equal(isDisposableRebindURL('http://acg-mail-tool.example.test/detail?email=a@outlook.example', inbox), true)
  assert.equal(isDisposableRebindURL('ant-browser://chatgpt-rebind/applied/abc', inbox), true)
  assert.equal(isDisposableRebindURL('chrome-extension://lhgoakpoeohpfniojgfglingkhkejnco/handoff.html', inbox), true)
  assert.equal(isDisposableRebindURL('chrome-extension://lhgoakpoeohpfniojgfglingkhkejnco/panel.html', inbox), false)
  assert.equal(isDisposableRebindURL('https://chatgpt.com/settings/account', inbox), false)
  assert.equal(isDisposableRebindURL('https://chatgpt.com/settings/security?view=sessions', inbox), false)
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

function signInAppsElement(innerText, properties = {}) {
  return {
    innerText,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 160, height: 24 }),
    querySelector: () => null,
    querySelectorAll: () => [],
    ...properties,
  }
}

function signInAppsDocument(t, main, buttons, dialogs = []) {
  globalThis.document = {
    querySelector: sel => sel === 'main' ? main : null,
    querySelectorAll: sel => sel.includes('dialog') ? dialogs : sel.includes('button') ? buttons : [],
  }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  t.after(() => {
    delete globalThis.document
    delete globalThis.getComputedStyle
  })
}

test('sign-in app count uses the security text fallback and preserves an unknown count', t => {
  const row = signInAppsElement('Sign in with ChatGPT\nReview apps')
  const main = signInAppsElement('Security and login\nSign in with ChatGPT\nReview apps\n2')
  signInAppsDocument(t, main, [row])
  assert.equal(signInAppCount(), 2)

  main.innerText = 'Security and login'
  assert.equal(signInAppCount(), -1)
  globalThis.document.querySelectorAll = () => []
  assert.equal(signInAppCount(), -1)
})

test('sign-in app cleanup revokes one app at a time and confirms only app revocation', t => {
  const clicks = []
  const button = (label, name) => signInAppsElement(label, { click: () => clicks.push(name) })
  const dialog = (copy, contents) => signInAppsElement(copy, {
    querySelectorAll: sel => sel.includes('button') ? contents : [],
    contains: node => contents.includes(node),
  })
  const entry = button('Sign in with ChatGPT\nReview apps\n2', 'open apps')
  const first = button('Revoke access', 'first app')
  const second = button('Revoke access', 'second app')
  const unrelated = button('Disconnect', 'outside apps')
  const logout = button('Log out', 'confirm logout')
  const confirm = button('Revoke access', 'confirm app revoke')
  const apps = dialog('Sign in with ChatGPT\nApp A\nRevoke access\nApp B\nRevoke access', [first, second])
  const session = dialog('Log out of session?\nLog out', [logout])
  const revocation = dialog('Revoke access?\nApp A\nRevoke access', [confirm])
  const dialogs = []
  signInAppsDocument(t, null, [unrelated, entry, first, second, logout, confirm], dialogs)

  assert.equal(pageCall('updateSignInApps').action, 'open')
  dialogs.push(session, apps)
  assert.equal(pageCall('updateSignInApps', 'open').action, 'revoke')
  assert.equal(pageCall('updateSignInApps', 'revoke').action, 'wait')
  dialogs.push(revocation)
  assert.equal(pageCall('updateSignInApps', 'revoke').action, 'confirm')
  assert.equal(pageCall('updateSignInApps', 'confirm').action, 'wait')
  assert.deepEqual(clicks, ['open apps', 'first app', 'confirm app revoke'])

  dialogs.splice(0, dialogs.length, dialog('Sign in with ChatGPT\nNo apps or sites are connected', []))
  assert.equal(signInAppCount(), 0)
})

test('sign-in app cleanup reads the All tab count and leaves other groups untouched', t => {
  const clicks = []
  const filtered = signInAppsElement('Other\n0', { getAttribute: name => name === 'aria-selected' ? 'true' : null })
  const all = signInAppsElement('All\n1')
  const disconnect = signInAppsElement('Disconnect', { click: () => clicks.push('app') })
  const unrelated = signInAppsElement('Disconnect', { click: () => clicks.push('device') })
  const group = (label, button) => signInAppsElement(label, {
    getAttribute: name => name === 'aria-label' ? label : null,
    querySelectorAll: sel => sel.includes('role="tab"') ? [filtered, all] : sel.includes('button') ? [button] : [],
  })
  signInAppsDocument(t, null, [])
  globalThis.document.querySelectorAll = sel => sel.includes('role="group"')
    ? [group('Devices', unrelated), group('Sign in with ChatGPT', disconnect)]
    : []

  assert.deepEqual(pageCall('updateSignInApps'), { action: 'revoke', count: 1 })
  assert.deepEqual(pageCall('updateSignInApps', 'revoke'), { action: 'wait', count: 1 })
  all.innerText = 'All\n0'
  assert.deepEqual(pageCall('updateSignInApps', 'revoke'), { action: 'wait', count: 0 })
  assert.deepEqual(clicks, ['app'])
})

const rebindMailbox = {
  site: 'https://key.example.test', profileId: 'fixture-profile', recordId: 7,
  gptEmail: 'before@example.test', outlookEmail: 'after@example.test',
  emailCodeURL: 'https://inbox.example.test/private-fixture',
  gptPassword: 'password-fixture', totpSecret: 'seed-fixture',
}
const recordUid = 'abcdef0123456789abcdef0123456789'
const confirmedRename = {
  ok: true, profileName: 'ops ' + rebindMailbox.outlookEmail, localSaved: true,
  localCommitted: true, recordUid, version: 8, conflict: false, pending: false,
}
const pendingRename = { ...confirmedRename, pending: true }
const preflightReply = { ok: true, localReady: true, recordUid, version: 7 }


test('writeback needs the confirmed settings email, an explicit receipt and an unambiguous result', async t => {
  let reply, calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return Response.json(reply)
  })
  const save = account => syncMailboxToKeyPouch(rebindMailbox, () => {}, account, preflightReply)
  const current = { matches: true, current: rebindMailbox.outlookEmail }
  for (const state of [null, { signedOut: true }, { matches: true, current: 'unrelated@example.test' }]) {
    await assert.rejects(save(state), /官网尚未确认/)
  }
  assert.equal(calls, 0)
  for (reply of [
    { ok: true, usernameError: 'local-protocol' },
    { ok: true, usernameUpdated: true, profileName: confirmedRename.profileName },
    { ...confirmedRename, usernameError: 'private-fixture' },
    { ...confirmedRename, recordUid: 'other' },
    { ...confirmedRename, version: undefined },
    { ...confirmedRename, version: 6 },
    { ...confirmedRename, version: 9 },
    { ...confirmedRename, conflict: true }, { ...confirmedRename, profileName: 'other@example.test' },
    { ...pendingRename, localSaved: false }, { ...pendingRename, localCommitted: false },
    { ...pendingRename, pending: undefined },
  ]) {
    await assert.rejects(save(current), error => {
      assert.equal(error.pauseRebind, true)
      assert.match(error.message, /已暂停并保留/)
      assert.doesNotMatch(error.message, /private-fixture|local-protocol|已完成/)
      return true
    })
  }
  reply = pendingRename
  assert.match((await save(current)).note, /本机账号列表.*待同步/)
  assert.equal(calls, 13)
})

function rebindRunFixture(t, replies, signedOut = false, preflight = preflightReply) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const delay = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (action, ms, ...args) => {
    if (ms >= 15000) return delay(action, ms, ...args)
    now += ms
    return delay(action, 0, ...args)
  })
  const tab = { id: 11, windowId: 1, status: 'complete', url: 'https://chatgpt.com/settings/account' }
  const inbox = { id: 12, windowId: 1, status: 'complete', url: rebindMailbox.emailCodeURL }
  const foreign = { id: 3, windowId: 1, active: true, status: 'complete', url: 'https://chatgpt.com/settings/account' }
  const foreignAuth = { id: 4, windowId: 1, status: 'complete', url: 'https://auth.openai.com/email-verification' }
  const calls = [], steps = [], requests = [], created = [], removed = []
  const owned = new Map()
  let submitted = false, firstCheck = true
  const original = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
  t.after(() => original ? Object.defineProperty(globalThis, 'chrome', original) : delete globalThis.chrome)
  globalThis.chrome = {
    tabs: {
      query: async () => [foreign, foreignAuth, ...owned.values()],
      get: async id => owned.get(id),
      create: async info => {
        assert.equal(info.active, false, 'work tab must be opened in the background')
        const opened = info.url === rebindMailbox.emailCodeURL ? inbox : tab
        Object.assign(opened, info)
        owned.set(opened.id, opened)
        created.push(opened.id)
        return opened
      },
      update: async (id, change) => {
        assert.ok(owned.has(id), 'automation tried to access a user tab')
        return Object.assign(owned.get(id), change)
      },
      remove: async id => {
        assert.ok(owned.has(id), 'cleanup tried to access a user tab')
        removed.push(id)
        owned.delete(id)
      },
    },
    scripting: { executeScript: async ({ target, args: [action] }) => {
      assert.ok(owned.has(target.tabId), 'a script was sent to a user tab')
      calls.push(action)
      let result
      switch (action) {
        case 'accountPageReady': case 'settingsReady': result = true; break
        case 'loggedInChatGPT':
          result = !(submitted && firstCheck)
          if (!result) { firstCheck = false; calls.push('signed-out') }
          break
        case 'accountEmailState':
          result = signedOut && !submitted
            ? { matches: false, current: rebindMailbox.gptEmail, canChange: true }
            : { matches: true, current: rebindMailbox.outlookEmail }
          if (result.matches) calls.push('verified')
          break
        case 'pageText': result = !submitted ? rebindMailbox.outlookEmail : 'Active sessions'; break
        case 'verificationState': result = !submitted ? 'code' : ''; break
        case 'inboxCode': result = '123456'; break
        case 'submitVerificationCode': submitted = true; result = 'submitted'; break
        case 'receiptEmailState': result = { matches: true, enabled: true }; break
        case 'billingEmailState': result = { matches: true, current: rebindMailbox.outlookEmail }; break
        case 'logoutOtherSessions': result = { loggedOut: 0 }; break
        case 'updateSignInApps': result = { count: 0 }; break
        default: result = false
      }
      return [{ result }]
    } },
  }
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body)
    requests.push(request)
    if (request.preflight) return Response.json(preflight, { status: preflight.ok ? 200 : 409 })
    calls.push('writeback')
    const next = replies.shift()
    return typeof next === 'number' ? Response.json({ ok: false }, { status: next }) : Response.json(next)
  })
  const run = () => runChatGPTRebind({
    api: chrome, mailbox: rebindMailbox, windowId: 1, onStatus: value => steps.push(value),
  })
  return { calls, steps, run, requests, created, removed, foreign, foreignAuth }
}

test('a sign-out alone never triggers a rename and progress never exposes the code', async t => {
  const { calls, steps, run, requests } = rebindRunFixture(t, [confirmedRename, confirmedRename], true)
  assert.equal(await run(), true)
  assert.ok(calls.indexOf('signed-out') >= 0)
  assert.ok(calls.indexOf('verified') > calls.indexOf('signed-out'))
  assert.ok(calls.indexOf('writeback') > calls.indexOf('verified'))
  assert.ok(calls.indexOf('billingEmailState') > calls.indexOf('writeback'))
  assert.deepEqual(requests.map(({ preflight, checkOnly, recordUid, version }) => [preflight, checkOnly, recordUid, version]), [
    [true, true, '', 0], [false, false, recordUid, 7], [false, true, recordUid, 8],
  ])
  assert.equal(steps.at(-1).step, 'done')
  assert.match(steps.at(-1).message, /账号列表.*本次登录早于换绑保存，未回填登录状态。请重新验证。/)
  assert.doesNotMatch(JSON.stringify(steps), /123456|private-fixture|password-fixture|seed-fixture/)
})

test('a confirmed local save may finish all steps while website sync is pending', async t => {
  const { calls, steps, run, requests, created, foreign, foreignAuth } = rebindRunFixture(t, [pendingRename, { ...pendingRename, version: 9 }])
  assert.equal(await run(), true)
  assert.deepEqual(created, [11])
  assert.equal(foreign.url, 'https://chatgpt.com/settings/account')
  assert.equal(foreign.active, true)
  assert.equal(foreignAuth.url, 'https://auth.openai.com/email-verification')
  assert.deepEqual(requests.map(item => item.checkOnly), [true, false, true])
  assert.ok(calls.includes('billingEmailState') && calls.includes('logoutOtherSessions') && calls.includes('updateSignInApps'))
  assert.equal(steps.at(-1).step, 'done')
  assert.match(steps.at(-1).message, /本机.*待同步/)
  assert.doesNotMatch(steps.at(-1).message, /本次登录早于换绑保存/)
})

test('a 409 never falls back to a protocol write or performs later actions', async t => {
  const { calls, steps, run, requests } = rebindRunFixture(t, [409])
  await assert.rejects(run(), /冲突.*保留/)
  assert.equal(requests.length, 2)
  assert.ok(calls.includes('verified') && calls.includes('writeback'))
  assert.ok(!calls.includes('billingEmailState') && !calls.includes('logoutOtherSessions'))
  assert.ok(!steps.some(item => ['sessions', 'apps', 'done'].includes(item.step)))
})

test('a conflict found after reconnecting during billing stops before session cleanup', async t => {
  const { calls, steps, run, requests } = rebindRunFixture(t, [pendingRename, { ...pendingRename, conflict: true }])
  await assert.rejects(run(), /冲突.*保留/)
  assert.deepEqual(requests.map(item => item.checkOnly), [true, false, true])
  assert.ok(calls.includes('billingEmailState') && !calls.includes('logoutOtherSessions'))
  assert.ok(!steps.some(item => ['sessions', 'apps', 'done'].includes(item.step)))
})

test('a failed local save stops before billing and retains sessions', async t => {
  const { calls, steps, run, requests } = rebindRunFixture(t, [500])
  await assert.rejects(run(), /本机保存失败.*保留/)
  assert.equal(requests.length, 2)
  assert.ok(calls.includes('verified') && calls.includes('writeback'))
  assert.ok(!calls.includes('billingEmailState') && !calls.includes('logoutOtherSessions'))
  assert.ok(!steps.some(item => ['sessions', 'apps', 'done'].includes(item.step)))
})

test('missing local binding stops before any change to the OpenAI account', async t => {
  const fixture = rebindRunFixture(t, [], false, { ok: false, bindingRequired: true })
  await assert.rejects(fixture.run(), /从 Ant 账号列表打开/)
  assert.deepEqual(fixture.calls, [])
  assert.equal(fixture.requests.length, 1)
  assert.equal(fixture.requests[0].preflight, true)
})

test('an older Ant reply without a record version stops before changing the OpenAI account', async t => {
  const fixture = rebindRunFixture(t, [], false, { ...preflightReply, version: undefined })
  await assert.rejects(fixture.run(), /从 Ant 账号列表打开/)
  assert.deepEqual(fixture.calls, [])
  assert.equal(fixture.requests.length, 1)
})
