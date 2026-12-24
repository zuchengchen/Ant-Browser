import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { pageCall } from './builtinassets/chatgpt-email-setup/pages.js'
import { extractHotmailOTP, extractVerificationCode } from './builtinassets/chatgpt-email-setup/inbox.js'
import { mailboxLine, normalizeSetupRecord, readChatGPTEmailSetup, stageChatGPTEmailSetup } from './builtinassets/chatgpt-email-setup/stage.js'
import { focusChatGPTTab, registerChatGPTEmailSetupWorker } from './builtinassets/chatgpt-email-setup/toolbar.js'
import { extractAuthenticatorSecret, generatePassword } from './builtinassets/chatgpt-email-setup/totp.js'
import { hotmailURL, steps, submitEmailCode } from './builtinassets/chatgpt-email-setup/run.js'
import { encodeChatGPTEmailSetupAppliedLink, fetchLocalChatGPTEmailSetup, notifyAntEmailSetupApplied } from './builtinassets/chatgpt-email-setup/sync.js'

const assets = new URL('./builtinassets/chatgpt-email-setup/', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('manifest.json', assets), 'utf8'))

test('manifest hosts ChatGPT and the Hotmail reader', () => {
  assert.equal(manifest.name, 'GPT 邮箱登录')
  assert.equal(manifest.version, '1.0.58')
  assert.equal(manifest.background.service_worker, 'worker-1.0.58.js')
  assert.ok(manifest.host_permissions.includes('https://chatgpt.com/*'))
  assert.deepEqual(manifest.host_permissions.filter(host => host.includes('hotmail-auth2')), [hotmailURL + '*'])
  assert.ok(manifest.permissions.includes('tabs'))
  assert.equal(manifest.permissions.includes('offscreen'), false)
})

test('setup steps cover login, hotmail OTP, password, 2FA and KeyPouch', () => {
  assert.deepEqual(steps.map(([id]) => id), ['login', 'verify', 'password', 'totp', 'sync', 'sessions', 'apps'])
  assert.equal(hotmailURL, 'https://hotmail-auth2.vercel.app/')
})

test('OpenAI verification fill and submit can run in the page world', async () => {
  const runSource = await readFile(new URL('run.js', assets), 'utf8')
  assert.match(runSource, /submitVerificationCode\|submitTOTP\|submitNewPassword/)
  assert.match(runSource, /world: scriptWorld\(action\)/)
})

test('OpenAI oops page is retryable, not a rejected code', () => {
  const location = { pathname: '/email-verification', origin: 'https://auth.openai.com' }
  const document = {
    title: 'Oops, an error occurred! - OpenAI',
    body: { innerText: 'Oops, an error occurred!' },
    querySelectorAll: () => [],
    querySelector: () => null,
  }
  assert.equal(runInNewContext(`(${pageCall})('verificationState')`, { location, document }), 'oops')
})

test('login state treats MFA challenge as totp', () => {
  const location = { pathname: '/mfa-challenge/abc', origin: 'https://auth.openai.com' }
  assert.equal(runInNewContext(`(${pageCall})('loginState')`, {
    location, document: { body: { innerText: '' }, querySelectorAll: () => [] },
  }), 'totp')
})

test('the reader ignores a tab redirected to a different origin', () => {
  for (const action of ['hotmailReady', 'hotmailFill', 'hotmailRead', 'hotmailCode']) {
    const location = { origin: 'https://hotmail-auth2.vercel.app.example.test' }
    assert.equal(runInNewContext(`(${pageCall})(action, null, hotmailURL)`, { action, location, hotmailURL }), null)
  }
})

test('only an official page can report a changed password or receive credential submissions', () => {
  const document = {
    body: { innerText: 'Password has been changed successfully.' },
    querySelector: () => null,
  }
  const evaluate = (action, origin) => runInNewContext(`(${pageCall})(action)`, {
    action, location: { origin }, document,
  })
  assert.equal(evaluate('passwordChangeConfirmed', 'https://auth.openai.com'), true)
  for (const action of ['passwordChangeConfirmed', 'securityState', 'submitNewPassword', 'submitTOTP']) {
    assert.equal(evaluate(action, 'https://chatgpt.com.example.test'), null)
  }
  assert.equal(evaluate('accountEmail', 'https://chatgpt.com.example.test'), '')
})

test('automation keeps ChatGPT tabs in the background', async () => {
  const runSource = await readFile(new URL('run.js', assets), 'utf8')
  assert.doesNotMatch(runSource, /say\('verify',.*\$\{code\}/)
  const toolbarSource = await readFile(new URL('toolbar.js', assets), 'utf8')
  assert.doesNotMatch(runSource, /windows\.update|active:\s*true/)
  assert.match(runSource, /withTabEditRetry/)
  assert.match(runSource, /clickContinueWithEmail/)
  assert.match(runSource, /scriptWorld/)
  assert.match(runSource, /wakePage/)
  assert.match(runSource, /waitVerificationOutcome/)
  assert.match(runSource, /resolveTotpSecret/)
  assert.match(runSource, /fetchLocalChatGPTEmailSetup/)
  assert.match(runSource, /submitTOTP', otp\.value/)
  assert.match(runSource, /used\.add\(code\)\s*\n\s*return done/)
  assert.doesNotMatch(runSource, /value === 'rejected' \|\| value === 'oops' \|\| value === 'code'/)
  assert.match(runSource, /密码和 2FA 均已就绪，没有新的写入/)
  assert.match(runSource, /账号已有密码，本机记录没有，正在改为新密码并保存/)
  assert.match(runSource, /localHasPassword/)
  assert.match(runSource, /passwordChangeBlocked/)
  assert.match(runSource, /限制 24 小时内再次修改密码/)
  assert.doesNotMatch(runSource, /state\?\.newPasswordForm \|\| state\?\.hasPassword \|\| state\?\.canChangePassword/)
  assert.doesNotMatch(runSource, /账号已有密码，不修改。/)
  assert.match(runSource, /logoutOtherSessionsAndApps/)
  assert.match(runSource, /permissions\/revoke/)
  assert.match(runSource, /world: 'MAIN'/)
  const pagesSource = await readFile(new URL('pages.js', assets), 'utf8')
  assert.match(pagesSource, /wakePage/)
  assert.match(pagesSource, /Submit\(\?:\\s\+code\)\?/)
  assert.match(pagesSource, /open-app/)
  assert.match(pagesSource, /refreshSignInApps/)
  assert.equal(toolbarSource.includes('offscreen.createDocument'), false)
  assert.equal(/tabs\.create\([^)]*runner/.test(toolbarSource), false)
  const runnerSource = await readFile(new URL('runner.js', assets), 'utf8')
  const panelSource = await readFile(new URL('panel.js', assets), 'utf8')
  assert.doesNotMatch(runnerSource, /tabs\.remove/)
  assert.match(panelSource, /runChatGPTEmailSetup/)
  assert.equal(panelSource.includes('runner.html'), false)
})

test('explicit focus opens only the selected task tab in its own window', async () => {
  const updates = []
  const api = { tabs: {
    async get(id) {
      if (id === 9) throw new Error('missing task')
      return { id, windowId: 7, incognito: id === 3, url: id === 1 ? 'https://example.test/' : 'https://auth.openai.com/authorize' }
    },
    async update(id, change) { updates.push({ id, change }) },
  } }
  assert.equal(await focusChatGPTTab(api, 7, 1), false)
  assert.equal(await focusChatGPTTab(api, 8, 2), false)
  assert.equal(await focusChatGPTTab(api, 7, 3), false)
  assert.equal(await focusChatGPTTab(api, 7, 9), false)
  assert.equal(await focusChatGPTTab(api, 7), false)
  assert.equal(await focusChatGPTTab(api, 7, 2), true)
  assert.deepEqual(updates, [{ id: 2, change: { active: true } }])
})

test('verification submits on the task tab without activation or selecting another OpenAI tab', async t => {
  const address = 'https://auth.openai.com/email-verification'
  const task = { id: 22, windowId: 6, active: false, status: 'complete', url: address }
  const other = { id: 21, windowId: 6, active: true, status: 'complete', url: address }
  const calls = []
  const restore = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
  t.after(() => restore ? Object.defineProperty(globalThis, 'chrome', restore) : delete globalThis.chrome)
  globalThis.chrome = {
    tabs: {
      async get(id) { assert.equal(id, task.id); return task },
      async query(query) { assert.deepEqual(query, { windowId: task.windowId }); return [other, task] },
      async update(id, change) {
        assert.equal(id, task.id)
        assert.deepEqual(change, { autoDiscardable: false })
      },
    },
    windows: { async update() { assert.fail('verification requested window activation') } },
    scripting: { async executeScript({ target, args }) {
      assert.equal(target.tabId, task.id)
      calls.push(args[0])
      if (args[0] === 'verificationState') return [{ result: 'code' }]
      if (args[0] === 'submitVerificationCode') {
        assert.equal(args[1], '123456')
        task.url = 'https://chatgpt.com/'
        return [{ result: 'submitted' }]
      }
      return [{ result: null }]
    } },
  }
  assert.equal(await submitEmailCode(task.id, '123456', () => {}), task.id)
  assert.deepEqual(calls, ['wakePage', 'verificationState', 'submitVerificationCode'])
  assert.equal(other.url, address)
  assert.equal(other.active, true)
})

test('the email toolbar only opens the progress page in the background', async t => {
  let click
  const created = []
  const restore = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
  t.after(() => restore ? Object.defineProperty(globalThis, 'chrome', restore) : delete globalThis.chrome)
  const record = { email: 'user@example.test', rawInfo: 'user@example.test|test|test|test', recordId: 41, site: 'https://key.example.test' }
  const stored = { get: async () => ({ antChatGPTEmailSetup: record }) }
  const api = {
    action: { onClicked: { addListener(listener) { click = listener } } },
    runtime: { id: 'fixture', getURL: path => 'chrome-extension://fixture/' + path, onMessage: { addListener() {} } },
    storage: { session: stored, local: stored },
    tabs: { query: async () => [], create: async details => created.push(details) },
  }
  globalThis.chrome = api
  registerChatGPTEmailSetupWorker(api)
  click({ id: 21, windowId: 6, incognito: false, active: true, url: 'https://chatgpt.com/' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].windowId, 6)
  assert.equal(created[0].active, false)
  assert.match(created[0].url, /\/panel\.html#run=/)
})

test('mailbox line prefers the matching email|password|token|client_id row', () => {
  const email = 'MaticeAlig3395@outlook.com'
  const line = 'MaticeAlig3395@outlook.com|pass|token|client'
  const raw = `note\n${line}\nother@example.test|x|y|z`
  assert.equal(mailboxLine(raw, email), line)
  assert.equal(mailboxLine(line, email), line)
  assert.equal(normalizeSetupRecord({ email, rawInfo: raw })?.email, email)
  assert.equal(normalizeSetupRecord({ email, raw_info: line })?.rawInfo, line)
  assert.equal(normalizeSetupRecord({ email, rawInfo: 'not-a-mailbox' }), null)
})

test('hotmail OTP prefers the latest OTP strip then OpenAI copy', () => {
  assert.equal(extractHotmailOTP('LATEST OTP CODE\n------\n123456\nCopy Code'), '123456')
  assert.equal(extractHotmailOTP('MÃ OTP MỚI NHẤT\n------\n654321'), '654321')
  assert.equal(extractHotmailOTP('MÃ OTP MỚI NHẤT\nOpenAI / ChatGPT\n349645\nCopy Code\nYour temporary ChatGPT login code\n056455'), '349645')
  assert.equal(extractHotmailOTP('MÃ XÁC MINH MỚI NHẤT\nOpenAI / ChatGPT • Inbox • 1p\n026268\nSao chép mã'), '026268')
  assert.equal(extractHotmailOTP('LATEST VERIFICATION CODE\nOpenAI / ChatGPT\n418203\nCopy code'), '418203')
  assert.equal(extractVerificationCode('Your ChatGPT verification code is 111222'), '111222')
})

test('stage keeps a local copy after session storage is cleared', async () => {
  const areas = { session: {}, local: {} }
  const area = name => ({
    async get(keys) {
      return Object.fromEntries(keys.map(key => [key, areas[name][key]]))
    },
    async set(values) { Object.assign(areas[name], values) },
    async remove(keys) { for (const key of keys) delete areas[name][key] },
  })
  globalThis.chrome = {
    runtime: { id: 'test', getURL: path => 'chrome-extension://test/' + path },
    storage: { session: area('session'), local: area('local') },
  }
  const input = { email: 'user@example.test', rawInfo: 'user@example.test|pass|token|client', site: 'https://key.example.test', recordId: 41 }
  assert.equal(await stageChatGPTEmailSetup(input), true)
  delete areas.session.antChatGPTEmailSetup
  const stored = await readChatGPTEmailSetup()
  assert.equal(stored.email, input.email)
  assert.equal(stored.rawInfo, input.rawInfo)
  assert.equal(stored.recordId, input.recordId)
})

test('plugin reads mailbox raw info from the local Ant API', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /\/api\/chatgpt-email-setup\/record$/)
    assert.equal(options.method, 'POST')
    return {
      json: async () => ({
        ok: true, email: 'user@example.test', rawInfo: 'user@example.test|pass|token|client',
        site: 'https://key.example.test', recordId: 41, totpSecret: 'JBSWY3DPEHPK3PXP', hasPassword: true,
      }),
    }
  }
  try {
    const record = await fetchLocalChatGPTEmailSetup()
    assert.equal(record.email, 'user@example.test')
    assert.equal(record.recordId, 41)
    assert.equal(record.totpSecret, 'JBSWY3DPEHPK3PXP')
    assert.equal(record.hasPassword, true)
    assert.match(record.rawInfo, /\|token\|/)
  } finally {
    globalThis.fetch = previous
  }
})

test('applied link encodes password-only then totp payloads', () => {
  const base = { email: 'user@example.test', site: 'https://key.example.test', recordId: 41 }
  const passwordLink = encodeChatGPTEmailSetupAppliedLink({ ...base, password: 'ChatGPT-pass-12' })
  const totpLink = encodeChatGPTEmailSetupAppliedLink({ ...base, totpSecret: 'JBSWY3DPEHPK3PXP' })
  const bothLink = encodeChatGPTEmailSetupAppliedLink({ ...base, password: 'ChatGPT-pass-12', totpSecret: 'JBSWY3DPEHPK3PXP' })
  assert.match(passwordLink, /^ant-browser:\/\/chatgpt-email-setup\/applied\//)
  assert.match(totpLink, /^ant-browser:\/\/chatgpt-email-setup\/applied\//)
  assert.match(bothLink, /^ant-browser:\/\/chatgpt-email-setup\/applied\//)
  assert.equal(encodeChatGPTEmailSetupAppliedLink(base), '')
})

test('authenticator secret comes from otpauth or grouped Base32', t => {
  assert.equal(extractAuthenticatorSecret('otpauth://totp/ChatGPT?secret=JBSWY3DPEHPK3PXP'), 'JBSWY3DPEHPK3PXP')
  assert.equal(extractAuthenticatorSecret('Enter this key\nJBSW Y3DP EHPK 3PXP'), 'JBSWY3DPEHPK3PXP')
  t.mock.method(crypto, 'getRandomValues', bytes => bytes.fill(60, 1))
  const password = generatePassword()
  assert.equal(password.length, 16)
  assert.match(password, /[A-Za-z]/)
  assert.match(password, /[0-9!@#$%^&*]/)
})

test('explicit local write rejection does not try another port or a protocol link', async t => {
  const urls = []
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    return Response.json({ ok: false, bindingRequired: true }, { status: 409 })
  })
  const result = await notifyAntEmailSetupApplied({ email: 'user@example.test', recordId: 5, password: 'fixture' })
  assert.deepEqual(result, { ok: false, bindingRequired: true })
  assert.deepEqual(urls, ['http://127.0.0.1:19876/api/chatgpt-email-setup/applied'])
})
