import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { once } from 'node:events'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'

const output = '/evidence'
const source = '/source/backend/internal/browser/builtinassets'
const results = []
const windowEvents = []
const children = []
const reports = createWriteStream(`${output}/focus.jsonl`, { flags: 'wx' })
function report(event) {
  reports.write(JSON.stringify(event) + '\n')
}

async function until(label, check, milliseconds = 18000) {
  const deadline = Date.now() + milliseconds
  do {
    const result = await check()
    if (result) return result
    await delay(120)
  } while (Date.now() < deadline)
  throw new Error('Timed out: ' + label)
}

function child(executable, args, log) {
  const proc = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const output = createWriteStream(log, { flags: 'wx' })
  proc.stdout.pipe(output, { end: false })
  proc.stderr.pipe(output, { end: false })
  proc.on('exit', () => output.end())
  children.push(proc)
  return proc
}

function command(tool, ...args) {
  return execFileSync(tool, args, { encoding: 'utf8' }).trim()
}

function windowID() {
  return Number(command('xdotool', 'getactivewindow'))
}

let barrierSequence = 0
async function barrier() {
  const value = ++barrierSequence
  command('xprop', '-root', '-f', 'ANT_BACKGROUND_FOCUS_MARKER', '32c',
    '-set', 'ANT_BACKGROUND_FOCUS_MARKER', String(value))
  await until('X11 focus observer barrier', () => windowEvents.some(event => event.kind === 'barrier' && event.value === value), 3000)
  return windowEvents.findIndex(event => event.kind === 'barrier' && event.value === value)
}

class CDP {
  constructor(socket) {
    this.socket = socket
    this.pending = new Map()
    this.sequence = 0
    socket.addEventListener('message', e => {
      const reply = JSON.parse(e.data)
      if (!reply.id || !this.pending.has(reply.id)) return
      const { resolve, reject } = this.pending.get(reply.id)
      this.pending.delete(reply.id)
      if (reply.error) reject(new Error(JSON.stringify(reply.error)))
      else resolve(reply.result)
    })
    socket.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('Chromium CDP closed unexpectedly'))
      this.pending.clear()
    })
  }

  send(method, params = {}, sessionId) {
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  async target(url) {
    const { targetId } = await until('target ' + url, async () => {
      const { targetInfos } = await this.send('Target.getTargets')
      return targetInfos.find(info => info.type === 'page' && info.url === url)
    })
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true })
    return sessionId
  }

  async eval(session, expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, session)
    assert(!exceptionDetails, exceptionDetails?.exception?.description || exceptionDetails?.text)
    return result.value
  }

  async click(session, selector) {
    const { x, y } = await this.eval(session, `(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
      if (!(rect.width && rect.height)) throw new Error('Button is not visible')
      return { x: rect.x + rect.width/2, y: rect.y + rect.height/2 }
    })()`)
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', x, y, clickCount: 1 }, session)
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x, y, clickCount: 1 }, session)
  }
}

// The temporary copy adds only a real Chrome shortcut to the existing
// toolbar action. Product .js files load byte-for-byte from this source run.
async function fixtureExtension(name, shortcut, probe = false) {
  const path = '/work/' + name
  await cp(`${source}/${name}`, path, { recursive: true })
  const manifestPath = path + '/manifest.json'
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert(!manifest.commands?._execute_action)
  manifest.commands = { ...manifest.commands, _execute_action: { suggested_key: { default: shortcut } } }
  await writeFile(manifestPath, JSON.stringify(manifest))
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
  const id = digest.slice(0, 32).replace(/[0-9a-f]/g, nibble => String.fromCharCode(97 + parseInt(nibble, 16)))
  if (probe) await writeFile(path + '/fixture-probe.html', '<title>Ant fixture controller</title>')
  return { path, origin: 'chrome-extension://' + id, version: manifest.version }
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

const syntheticKey = 'sk-ant-focus-fixture-0000000000001'
const account = {email:'background@example.test', site:'http://127.0.0.1:1', recordId:1,
  hasPassword:true, totpSecret:'JBSWY3DPEHPK3PXP'}
account.rawInfo = account.email + '|synthetic-password|synthetic-token|synthetic-client'
const recordUid = 'synthetic-record'
const enrollmentSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const recoveryPassword = 'synthetic-staged-password'
let allowRecord = false
let manualChallenge = false
let passwordMode = ''
let passwordMenuUses = 0
let passwordReadbacks = 0
let recoveryChecks = 0
let authenticatorConfirmed = false
let authenticatorEnrollments = 0
let authenticatorReadbacks = 0
let submittedPassword
let savedPassword
let savedAuthenticator
let localVersion = 1
let nextBatchBlocked = false
let submissions = 0
const verificationPosts = []
const platformHTML = `<!doctype html><title>API Keys fixture</title>
<button id="open">Create new secret key</button>
<dialog id="create"><h1>Create new secret key</h1>
<label for="expiry">Expiration</label><select id="expiry"><option>Never</option><option>7 days</option></select>
<button id="submit">Create secret key</button></dialog>
<dialog id="save"><h1>Save your key</h1><p></p><button id="done">Done</button></dialog>
<script>
  document.querySelector('#open').onclick = () => document.querySelector('#create').showModal()
  document.querySelector('#submit').onclick = async () => {
    const result = await fetch('/_submitted', { method: 'POST',
      body: JSON.stringify({ hidden: document.hidden, focused: document.hasFocus(),
        duration: document.querySelector('#expiry').selectedOptions[0].textContent }) }).then(r => r.json())
    document.querySelector('#create').close()
    document.querySelector('#save p').textContent = result.key
    document.querySelector('#save').showModal()
  }
  document.querySelector('#done').onclick = () => document.querySelector('#save').close()
</script>`

function verificationHTML() {
  return `<!doctype html><title>Background email verification fixture</title>
<main><h1>Check your email</h1><form><input name="code" autocomplete="one-time-code" maxlength="6">
<button type="submit">Verify</button></form></main>
<script>
  const genuineHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get
  let submitting = false
  document.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault()
    if (submitting) return
    submitting = true
    const verified = await fetch('/_verified', { method: 'POST',
      body: JSON.stringify({ code: event.currentTarget.elements.code.value,
        hidden: genuineHidden.call(document), focused: document.hasFocus() }) }).then(r => r.ok)
    if (verified) location.assign('/verified')
  })
</script>`
}

function passwordForm() {
  return `<form><input type="password" name="password" required>
    <input type="password" name="confirmation" required><button type="submit">Save</button></form>
  <script>
    document.querySelector('form').onsubmit = async event => {
      event.preventDefault()
      const {password, confirmation} = event.target.elements
      const reply = await fetch('/_password', { method: 'POST',
        body: JSON.stringify({password: password.value, confirmation: confirmation.value}) })
      if (!reply.ok) return
      document.querySelector('main').innerHTML = '<p>Password changed successfully</p>'
    }
  </script>`
}

function passwordMenu() {
  return `<section>
    <div><div>Password</div><div>Manage the password you use to log in</div></div>
    <div><button id="password-actions" type="button" aria-label="Password actions"
      aria-haspopup="menu" aria-expanded="false">⋯</button></div>
  </section>
  <script>
    const trigger = document.querySelector('#password-actions')
    trigger.addEventListener('pointerdown', () => {
      if (trigger.getAttribute('aria-expanded') === 'true') return
      trigger.setAttribute('aria-expanded', 'true')
      trigger.setAttribute('aria-controls', 'password-menu')
      const menu = document.createElement('div')
      menu.id = 'password-menu'
      menu.setAttribute('role', 'menu')
      menu.setAttribute('aria-labelledby', trigger.id)
      menu.innerHTML = '<div role="menuitem">Change</div>'
      menu.firstElementChild.onclick = async () => {
        const reply = await fetch('/_password-menu', { method: 'POST',
          body: JSON.stringify({ hidden: document.hidden, focused: document.hasFocus() }) })
        if (reply.ok) location.assign('https://auth.openai.com/new-password')
      }
      document.body.append(menu)
    })
  </script>`
}

function authenticatorSettings() {
  if (passwordMode === 'change' && !authenticatorConfirmed) {
    return `<section><h2>Multi-factor authentication (MFA)</h2>
      <div>
        <div id="security-authenticator" role="group" aria-label="Use an authenticator code">
          <button type="button" aria-describedby="_r_62_-description"
            onclick="location.assign('/settings/security?action=enable&amp;factor=totp')">Use an authenticator code</button>
        </div>
        <div id="security-text-message" role="group" aria-label="Use a text message">
          <button type="button" aria-describedby="_r_61_-description"
            onclick="location.assign('/unexpected-sms-enrollment')">Use a text message</button>
        </div>
        <div id="_r_62_-description">Use one-time codes from an authenticator app</div>
        <div id="_r_61_-description">Use codes sent by text message</div>
      </div>
    </section>`
  }
  return `<section><h2>Multi-factor authentication (MFA)</h2>
    <div id="security-text-message">
      <div><div id="_r_61_-label">Text message</div><div id="_r_61_-description">Use codes sent by text message</div></div>
      <button type="button" role="switch" aria-checked="false" aria-labelledby="_r_61_-label"
        aria-describedby="_r_61_-description" onclick="location.assign('/unexpected-sms-enrollment')"></button>
    </div>
    <div id="security-authenticator">
      <div><div id="_r_62_-label">Authenticator app</div><div id="_r_62_-description">Use one-time codes from an authenticator app</div></div>
      <div><div>On</div><button type="button" aria-label="Authenticator app actions" aria-haspopup="menu"
        aria-expanded="false" onclick="location.assign('/unexpected-authenticator-menu')"></button></div>
    </div></section>`
}

function authenticatorSetup() {
  return `<main><h1>Set up an authenticator app</h1><p>${enrollmentSecret}</p>
    <form><input name="code" autocomplete="one-time-code" required><button type="submit">Verify</button></form>
  </main>
  <script>
    let submitting = false
    document.querySelector('form').onsubmit = async event => {
      event.preventDefault()
      if (submitting) return
      submitting = true
      const reply = await fetch('/_totp', { method: 'POST',
        body: JSON.stringify({ code: event.target.elements.code.value, hidden: document.hidden,
          focused: document.hasFocus() }) })
      if (reply.ok) location.replace('/settings/security')
    }
  </script>`
}

function fixtureAuthenticatorCode(offset) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const digest = createHmac('sha1', '12345678901234567890').update(counter).digest()
  const code = (digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1000000
  return String(code).padStart(6, '0')
}

const fixtureErrors = []
function fixture(task) {
  return (req, res) => void task(req, res).catch(error => {
    fixtureErrors.push(error.message)
    res.statusCode = 500
    res.end()
  })
}

const servers = []
async function serve() {
  const sentinel = createHttpServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(`<!doctype html><title>Ant focus fixture ${req.url === '/secondary' ? 'SECOND' : 'PRIMARY'}</title>`)
  })
  servers.push(sentinel)
  const sentinelPort = await listen(sentinel)
  command('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-days', '1', '-subj', '/CN=auth.openai.com',
    '-addext', 'subjectAltName=DNS:auth.openai.com,DNS:platform.openai.com,DNS:chatgpt.com,DNS:hotmail-auth2.vercel.app',
    '-keyout', '/work/fixture-key.pem', '-out', '/work/fixture-cert.pem')
  const ant = createHttpServer(fixture(async (req, res) => {
    if (!allowRecord) { res.statusCode = 404; res.end(); return }
    const request = JSON.parse(await readBody(req))
    assert(req.method === 'POST')
    assert(!request.email || request.email === account.email)
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/chatgpt-email-setup/record') {
      const hasPassword = passwordMode ? !!savedPassword : account.hasPassword
      // The change case enrolls a new authenticator. The other cases already have a seed.
      const totpSecret = passwordMode === 'change' ? savedAuthenticator || '' : account.totpSecret
      res.end(JSON.stringify({ok:true, ...account, hasPassword, totpSecret})); return
    }
    if (req.url === '/api/chatgpt-email-setup/applied') {
      assert(request.site === account.site && request.recordId === account.recordId)
      if (!request.checkOnly) {
        assert.equal(request.version, localVersion)
        assert(passwordMode && Boolean(request.password) !== Boolean(request.totpSecret))
        if (request.password) {
          assert(!savedPassword && request.password === submittedPassword)
          assert.deepEqual(await pendingPassword(request.password), { matches: true, confirmed: true, version: localVersion })
          savedPassword = request.password
        } else {
          assert(passwordMode === 'change' && savedPassword && authenticatorConfirmed && !savedAuthenticator)
          assert.equal(request.totpSecret, enrollmentSecret)
          assert.deepEqual(await pendingAuthenticator(), { matchesSeed: true, confirmed: true, version: localVersion })
          savedAuthenticator = request.totpSecret
        }
        localVersion++
        res.end(JSON.stringify({ok:true, localSaved:true, localCommitted:true, pending:false})); return
      }
      if (request.password) {
        if (passwordMode === 'add' && !savedPassword) {
          assert.equal(request.password, recoveryPassword)
          assert.deepEqual(await pendingPassword(request.password), { matches: true, confirmed: false, version: localVersion })
          assert.equal(++recoveryChecks, 1)
          res.statusCode = 409
          res.end(JSON.stringify({ok:false})); return
        }
        assert(passwordMode && savedPassword && request.password === savedPassword)
        const pending = passwordReadbacks === 0
          ? { matches: true, confirmed: true, version: localVersion - 1 } : null
        assert.deepEqual(await pendingPassword(request.password), pending)
        passwordReadbacks++
      }
      if (request.totpSecret) {
        assert(passwordMode === 'change' && savedAuthenticator && request.totpSecret === savedAuthenticator)
        authenticatorReadbacks++
      }
      res.end(JSON.stringify({ok:true, localReady:true, recordUid, version:localVersion})); return
    }
    throw new Error('Unexpected local bridge request')
  }))
  servers.push(ant)
  ant.listen(19876, '127.0.0.1')
  await once(ant, 'listening')
  const localSites = createHttpsServer({
    key: await readFile('/work/fixture-key.pem'), cert: await readFile('/work/fixture-cert.pem'),
  }, fixture(async (req, res) => {
    const url = new URL(req.url, 'https://' + req.headers.host)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (url.pathname === '/favicon.ico') { res.statusCode = 404; res.end(); return }
    if (url.hostname === 'chatgpt.com' && url.pathname === '/') {
      if (passwordMode) {
        res.end('<main><button aria-label="Open profile menu">Profile</button></main>')
        return
      }
      res.writeHead(302, {Location: 'https://auth.openai.com/' + (manualChallenge ? 'manual' : 'email-verification')})
      res.end(); return
    }
    if (url.hostname === 'chatgpt.com' && url.pathname === '/settings/account') {
      res.end('<main><div>Email</div><div>The email address linked to your account</div><div>' + account.email + '</div></main>')
      return
    }
    if (url.hostname === 'chatgpt.com' && url.pathname === '/settings/security') {
      if (passwordMode) {
        if (url.searchParams.get('action') === 'enable') {
          assert(passwordMode === 'change' && savedPassword && !authenticatorConfirmed)
          assert.equal(++authenticatorEnrollments, 1)
          report({ fixtureStage: 'authenticator-enrollment-opened' })
          res.end(authenticatorSetup()); return
        }
        let password = '<button>Change password</button>'
        if (!savedPassword) {
          password = passwordMode === 'change' ? passwordMenu() : `
            <button onclick="document.querySelector('dialog').showModal()">Add password</button>
            <dialog role="dialog">${passwordForm()}</dialog>`
        }
        res.end(`<main><h1>Security and login</h1><p>Active sessions</p>
          <section>Passkeys<button onclick="document.title='Unexpected click'">Add</button></section>${password}
          ${authenticatorSettings()}
          <h2>Sign in with ChatGPT</h2><p>0 apps</p></main>`)
        return
      }
      res.end(`<main><button>Password Change</button>${authenticatorSettings()}</main>`)
      return
    }
    if (url.hostname === 'chatgpt.com' && url.pathname === '/_password-menu' && req.method === 'POST') {
      assert.equal(passwordMode, 'change')
      assert.deepEqual(JSON.parse(await readBody(req)), { hidden: true, focused: false })
      assert.equal(++passwordMenuUses, 1)
      res.end('OK'); return
    }
    if (url.hostname === 'auth.openai.com' && url.pathname === '/new-password') {
      assert.equal(passwordMode, 'change')
      assert.equal(passwordMenuUses, 1)
      res.end(`<main><h1>Change your password</h1>${passwordForm()}</main>`); return
    }
    if (['chatgpt.com', 'auth.openai.com'].includes(url.hostname) && url.pathname === '/_password' && req.method === 'POST') {
      const {password, confirmation} = JSON.parse(await readBody(req))
      assert(passwordMode && !submittedPassword && password.length >= 12 && password === confirmation)
      assert.equal(url.hostname, passwordMode === 'change' ? 'auth.openai.com' : 'chatgpt.com')
      assert.deepEqual(await pendingPassword(password), { matches: true, confirmed: false, version: localVersion })
      if (passwordMode === 'add') {
        assert.equal(recoveryChecks, 1)
        assert.equal(password, recoveryPassword)
        assert.equal(savedPassword, undefined)
      }
      submittedPassword = password
      res.end('OK'); return
    }
    if (url.hostname === 'chatgpt.com' && url.pathname === '/_totp' && req.method === 'POST') {
      assert(passwordMode === 'change' && savedPassword && !authenticatorConfirmed)
      const { code, hidden, focused } = JSON.parse(await readBody(req))
      assert([fixtureAuthenticatorCode(0), fixtureAuthenticatorCode(-1)].includes(code))
      assert(hidden && !focused)
      assert.deepEqual(await pendingAuthenticator(), { matchesSeed: true, confirmed: false, version: localVersion })
      authenticatorConfirmed = true
      res.end('OK'); return
    }
    if (url.hostname === 'hotmail-auth2.vercel.app' && url.pathname === '/') {
      res.end(`<input id="singleLineInput"><button id="heroReadSingleBtn">Read</button>
        <p id="singleOtpCode"></p><script>
          document.querySelector('button').onclick = () => {
            if (document.querySelector('input').value === ${JSON.stringify(account.rawInfo)})
              document.querySelector('#singleOtpCode').textContent = '123456'
          }
        </script>`)
      return
    }
    if (url.hostname === 'auth.openai.com' && url.pathname === '/email-verification') {
      res.end(verificationHTML()); return
    }
    if (url.hostname === 'auth.openai.com' && url.pathname === '/_verified' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req))
      assert.deepEqual(body, { code: '123456', hidden: true, focused: false })
      verificationPosts.push(body)
      res.end('Verified'); return
    }
    if (url.hostname === 'auth.openai.com' && ['/verified', '/manual'].includes(url.pathname)) {
      res.end(url.pathname === '/manual'
        ? '<title>Verify you are human</title><h1>Fixture manual authorization page</h1>'
        : `<script>location.replace('https://chatgpt.com/settings/account')</script>`)
      return
    }
    if (url.hostname === 'platform.openai.com' && url.pathname === '/api-keys') {
      res.end(nextBatchBlocked ? '<main><p role="alert">Access denied: sign in</p></main>' : platformHTML); return
    }
    if (url.hostname === 'platform.openai.com' && url.pathname === '/_submitted' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req))
      assert.deepEqual(body, { hidden: true, focused: false, duration: '7 days' })
      assert(!nextBatchBlocked)
      submissions++
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ key: syntheticKey })); return
    }
    throw new Error('Unexpected fixture request ' + url.pathname)
  }))
  servers.push(localSites)
  const port = await listen(localSites)
  const cert = command('openssl', 'x509', '-in', '/work/fixture-cert.pem', '-pubkey', '-noout')
  const publicKey = execFileSync('openssl', ['pkey', '-pubin', '-outform', 'DER'], { input: cert })
  return {
    primary: `http://127.0.0.1:${sentinelPort}/primary`,
    secondary: `http://127.0.0.1:${sentinelPort}/secondary`,
    resolver: ['auth.openai.com', 'platform.openai.com', 'chatgpt.com', 'hotmail-auth2.vercel.app'].map(host => `MAP ${host} 127.0.0.1:${port}`).join(','),
    cert: createHash('sha256').update(publicKey).digest('base64'),
  }
}

async function readBody(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    assert(body.length <= 4096)
  }
  return body
}

let controller
let cdp
function view(source) { return cdp.eval(controller, source) }
function pendingPassword(password) {
  const key = JSON.stringify('antChatGPTEmailSetupPendingPassword:' + recordUid)
  return view(`chrome.storage.local.get(${key}).then(values => {
    const pending = values[${key}]
    return pending ? {
      matches: pending.password === ${JSON.stringify(password)},
      confirmed: pending.confirmed,
      version: pending.version,
    } : null
  })`)
}

function pendingAuthenticator() {
  const key = JSON.stringify('antChatGPTEmailSetupPendingAuthenticator:' + recordUid)
  return view(`chrome.storage.local.get(${key}).then(values => {
    const pending = values[${key}]
    return pending ? {
      matchesSeed: pending.secret === ${JSON.stringify(enrollmentSecret)},
      confirmed: pending.confirmed,
      version: pending.version,
    } : null
  })`)
}
function tabByID(id) { return view(`chrome.tabs.get(${id})`) }
function activateTab(id) { return view(`chrome.tabs.update(${id}, {active: true})`) }
function selectWindow(xid) { command('xdotool', 'windowactivate', '--sync', String(xid)) }
function selected(tab) {
  return view(`chrome.tabs.query({windowId:${tab.windowId},active:true}).then(tabs => tabs[0].id)`)
}

async function observation(body) {
  const startWindow = await barrier()
  const window = windowID()
  const state = command('xprop', '-id', String(window), '_NET_WM_STATE')
  const tabStart = await view('window.activationEvents.length')
  const observed = await body()
  await delay(200)
  const endWindow = await barrier()
  const events = {
    window: windowEvents.slice(startWindow + 1, endWindow).filter(e =>
      e.kind !== 'barrier' && (e.kind !== 'visibility' || e.value === window)),
    tabs: await view(`window.activationEvents.slice(${tabStart})`),
    windowBefore: window,
    windowAfter: windowID(),
  }
  assert.equal(command('xprop', '-id', String(window), '_NET_WM_STATE'), state)
  assert.deepEqual(fixtureErrors, [])
  return { events, observed }
}

function quiet(result) {
  assert.deepEqual(result.events.window, [])
  assert.deepEqual(result.events.tabs, [])
  assert.equal(result.events.windowAfter, result.events.windowBefore)
}

async function scenario(scenario, check) {
  const observed = await check()
  const result = { scenario, passed: true, observed }
  results.push(result)
  report(result)
  console.log('PASS ' + scenario)
}

async function main() {
  await until('window manager', () => /window id # 0x[1-9a-f]/i.test(command('xprop', '-root', '_NET_SUPPORTING_WM_CHECK')), 6000)
  const email = await fixtureExtension('chatgpt-email-setup', 'Alt+Shift+G', true)
  const keys = await fixtureExtension('openai-api-keys', 'Alt+Shift+K')
  report({ extensions: { email: email.version, keys: keys.version } })
  const sites = await serve()
  const chrome = child(process.env.ANT_PLUGIN_BACKGROUND_CHROMIUM, [
    '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run',
    '--disable-search-engine-choice-screen', '--no-default-browser-check', '--password-store=basic',
    '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=/work/chrome',
    '--disable-extensions-except=' + email.path + ',' + keys.path,
    '--load-extension=' + email.path + ',' + keys.path,
    '--host-resolver-rules=' + sites.resolver, '--ignore-certificate-errors-spki-list=' + sites.cert,
    sites.primary,
  ], output + '/chromium.log')
  const address = await until('Chrome started', async () => {
    assert.equal(chrome.exitCode, null)
    return (await readFile('/work/chrome/DevToolsActivePort', 'utf8').catch(() => '')).trim() || false
  })
  const [port, socketPath] = address.split('\n')
  const socket = new WebSocket(`ws://127.0.0.1:${port}${socketPath}`)
  await once(socket, 'open')
  cdp = new CDP(socket)
  await cdp.target(sites.primary)
  const primaryWindow = await until('primary window focus', () => windowID())
  const controllerURL = email.origin + '/fixture-probe.html'
  await cdp.send('Target.createTarget', { url: controllerURL, background: true })
  controller = await cdp.target(controllerURL)
  await until('observer extension document loaded', () => view(
    `location.href === ${JSON.stringify(controllerURL)} && !!globalThis.chrome?.tabs?.onActivated`,
  ).catch(() => false))
  await view(`window.activationEvents = []
    chrome.tabs.onActivated.addListener(e => window.activationEvents.push(e))
  `)
  async function tabFor(url) {
    return until('tab for ' + url,
      () => view(`chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === ${JSON.stringify(url)}) ?? null)`))
  }
  const primary = await tabFor(sites.primary)
  const alternate = await view(`chrome.tabs.create({windowId:${primary.windowId},url:'about:blank#alternate',active:false})`)
  const second = await view(`chrome.windows.create({url:${JSON.stringify(sites.secondary)},focused:true})`)
  const secondWindow = await until('second foreground browser window', () => {
    const current = windowID()
    return current !== primaryWindow && current
  })
  const secondary = await tabFor(sites.secondary)
  assert.equal(secondary.windowId, second.id)
  selectWindow(primaryWindow)
  const monitor = child('/work/watch', [String(primaryWindow), String(secondWindow)], output + '/watch.log')
  const reader = createInterface({ input: monitor.stdout })
  void (async () => {
    for await (const line of reader) windowEvents.push(JSON.parse(line))
  })()
  await until('X11 focus and window state observer ready', () => windowEvents.some(event => event.kind === 'ready'))

  await scenario('calibrate-active-window', async () => {
    const result = await observation(async () => {
      selectWindow(secondWindow)
      assert.equal(windowID(), secondWindow)
      selectWindow(primaryWindow)
      return { transient: secondWindow }
    })
    assert.equal(result.events.windowBefore, result.events.windowAfter)
    assert(result.events.window.filter(e => e.kind === 'window').length >= 2)
    const visibility = result.events.window.filter(e => e.kind === 'visibility')
    assert(visibility.some(e => e.visibility === 'partial' || e.visibility === 'full'))
    assert.equal(visibility.at(-1)?.visibility, 'unobscured')
    assert.throws(() => quiet(result), assert.AssertionError)

    const properties = () => command('xprop', '-id', String(primaryWindow), '_NET_WM_STATE')
    const original = properties()
    const state = await observation(async () => {
      await view(`chrome.windows.update(${primary.windowId}, {state:'maximized'})`)
      await until('maximized foreground sentinel', () => properties().includes('_NET_WM_STATE_MAXIMIZED_VERT'))
      await view(`chrome.windows.update(${primary.windowId}, {state:'normal'})`)
      await until('restored foreground sentinel', () => properties() === original)
      return { maximizedAndRestored: primaryWindow }
    })
    assert(state.events.window.filter(e => e.kind === 'state' && e.value === primaryWindow).length >= 2)
    assert.equal(state.events.windowBefore, state.events.windowAfter)
    assert.throws(() => quiet(state), assert.AssertionError)
    return { focus: result, state }
  })
  await scenario('calibrate-active-tab', async () => {
    const result = await observation(async () => {
      await activateTab(alternate.id)
      assert.equal(await selected(primary), alternate.id)
      await activateTab(primary.id)
      return { transient: alternate.id }
    })
    assert.deepEqual(result.events.tabs.map(event => event.tabId), [alternate.id, primary.id])
    assert.throws(() => quiet(result), assert.AssertionError)
    return result
  })

  let panel
  await scenario('toolbar-no-switch', async () => {
    const result = await observation(async () => {
      command('xdotool', 'key', '--clearmodifiers', 'alt+shift+g')
      panel = await tabFor(email.origin + '/panel.html')
      assert.equal(panel.windowId, primary.windowId)
      assert.equal(await selected(primary), primary.id)
      assert.equal((await tabByID(primary.id)).url, sites.primary)
      return { panel: panel.id, selected: primary.id }
    })
    quiet(result)
    return result
  })

  let auth
  allowRecord = true
  await scenario('second-window-background-verification', async () => {
    const beforeSwitch = await observation(async () => {
      command('xdotool', 'key', '--clearmodifiers', 'alt+shift+g')
      auth = await tabFor('https://auth.openai.com/email-verification')
      assert.equal(auth.windowId, primary.windowId)
      assert.equal(await selected(primary), primary.id)
      return { taskTab: auth.id }
    })
    quiet(beforeSwitch)
    selectWindow(secondWindow)
    const result = await observation(async () => {
      const panelSession = await cdp.target(email.origin + '/panel.html')
      await until('full toolbar verification and completion', () => cdp.eval(panelSession,
        'document.querySelector("#status").textContent.includes("密码和 2FA 均已就绪")'), 50000)
      assert.equal((await tabByID(auth.id)).url, 'https://chatgpt.com/settings/security')
      assert.equal(verificationPosts.length, 1)
      assert.equal(await selected(primary), primary.id)
      assert.equal(await selected(secondary), secondary.id)
      assert.equal((await tabByID(secondary.id)).url, sites.secondary)
      return { tab: auth.id, formSubmissions: verificationPosts.length, completed: true }
    })
    quiet(result)
    return { start: beforeSwitch, finish: result }
  })

  await scenario('standalone-password-automation', async () => {
    selectWindow(primaryWindow)
    const panelSession = await cdp.target(email.origin + '/panel.html')
    const cases = {}
    for (const mode of ['add', 'change']) {
      passwordMode = mode
      submittedPassword = savedPassword = undefined
      passwordReadbacks = 0
      localVersion = 1
      const startingTab = mode === 'add' ? panel : primary
      await activateTab(startingTab.id)
      if (mode === 'add') {
        await view(`chrome.storage.local.set(${JSON.stringify({
          ['antChatGPTEmailSetupPendingPassword:' + recordUid]: {
            password: recoveryPassword, version: localVersion, confirmed: false,
          },
        })})`)
        await until('start button ready to resume a staged password', () => cdp.eval(panelSession,
          '!(document.querySelector("#start").disabled || document.querySelector("#start").hidden)'))
      }
      const result = await observation(async () => {
        if (mode === 'add') await cdp.click(panelSession, '#start')
        else command('xdotool', 'key', '--clearmodifiers', 'alt+shift+g')
        await until(`${mode} password saved and workflow completed`, () => savedPassword && cdp.eval(panelSession,
          `document.querySelector('#status').textContent.includes('本次修改已保存到 Ant')`), 50000).catch(async error => {
          const status = await cdp.eval(panelSession, "document.querySelector('#status').textContent")
          throw new Error(`${error.message}. Panel status: ${status}`)
        })
        await until('password panel lock released', () => cdp.eval(panelSession,
          '!document.querySelector("#start").disabled'))
        assert(savedPassword && savedPassword === submittedPassword)
        assert.equal(passwordReadbacks, 2)
        assert.equal(await pendingPassword(savedPassword), null)
        assert.equal(passwordMenuUses, Number(mode === 'change'))
        assert.equal(authenticatorEnrollments, Number(mode === 'change'))
        assert.equal(authenticatorConfirmed && savedAuthenticator === enrollmentSecret, mode === 'change')
        assert.equal(authenticatorReadbacks, Number(mode === 'change'))
        assert.equal(await pendingAuthenticator(), null)
        const tabs = await view(`chrome.tabs.query({windowId:${primary.windowId},url:'https://chatgpt.com/settings/security'})`)
        assert(tabs.some(tab => tab.id !== auth.id))
        assert.equal(verificationPosts.length, 1)
        assert.equal(await selected(primary), startingTab.id)
        return { passwordSaved: true, readbackConfirmed: true, menuUses: passwordMenuUses,
          enrolledAuthenticator: authenticatorConfirmed, stagedCandidateReused: savedPassword === recoveryPassword, completed: true }
      })
      quiet(result)
      cases[mode] = result
    }
    passwordMode = ''
    return cases
  })

  await scenario('explicit-approval-tab', async () => {
    selectWindow(primaryWindow)
    manualChallenge = true
    const manual = await observation(async () => {
      command('xdotool', 'key', '--clearmodifiers', 'alt+shift+g')
      const waiting = await tabFor('https://auth.openai.com/manual')
      const panelSession = await cdp.target(email.origin + '/panel.html')
      await until('positive manual status on email setup panel', () => cdp.eval(panelSession,
        'document.querySelector("#status").textContent.includes("人工验证") && !document.querySelector("#show-chatgpt").hidden'))
      assert.equal(await selected(primary), primary.id)
      return { waiting, panelSession }
    })
    quiet(manual)
    const { waiting, panelSession } = manual.observed
    await activateTab(panel.id)
    const result = await observation(async () => {
      await cdp.click(panelSession, '#show-chatgpt')
      await until('explicit selected authorization tab', async () => await selected(primary) === waiting.id)
      assert.equal((await tabByID(secondary.id)).url, sites.secondary)
      return { selectedAfterClick: waiting.id }
    })
    assert.deepEqual(result.events.tabs.map(event => event.tabId), [waiting.id])
    assert.equal(result.events.windowAfter, primaryWindow)
    return { beforeClick: manual, afterClick: result }
  })

  await activateTab(primary.id)
  command('xdotool', 'key', '--clearmodifiers', 'alt+shift+k')
  const keyPage = await tabFor(keys.origin + '/keys.html')
  const keyPanel = await cdp.target(keys.origin + '/keys.html')
  await until('API Keys controls ready', async () => await cdp.eval(keyPanel, '!document.querySelector("#start").disabled'))
  await activateTab(keyPage.id)
  await cdp.eval(keyPanel, 'document.querySelector("#quantity").value = "1"')

  await scenario('background-completion', async () => {
    const result = await observation(async () => {
      await cdp.click(keyPanel, '#start')
      await until('positive API key completion', async () => await cdp.eval(keyPanel,
        `document.querySelector('#keys').value === ${JSON.stringify(syntheticKey)} && document.querySelector('#finish').hidden`))
      assert.equal(submissions, 1)
      assert.equal(await selected(keyPage), keyPage.id)
      assert.equal((await tabByID(primary.id)).url, sites.primary)
      return { websiteSubmissions: submissions, savedKeys: 1 }
    })
    quiet(result)
    return result
  })

  await scenario('background-cancel', async () => {
    const result = await observation(async () => {
      nextBatchBlocked = true
      await cdp.click(keyPanel, '#start')
      await until('positive waiting batch before cancel', async () => await cdp.eval(keyPanel,
        '!document.querySelector("#finish").hidden && !document.querySelector("#resume").hidden'))
      await cdp.click(keyPanel, '#finish')
      await until('positive stopped batch', async () => await cdp.eval(keyPanel,
        'document.querySelector("#finish").hidden && !document.querySelector("#start").disabled'))
      assert.equal(submissions, 1)
      assert.equal(await selected(keyPage), keyPage.id)
      assert.equal((await tabByID(primary.id)).url, sites.primary)
      return { cancelled: true, websiteSubmissions: submissions }
    })
    quiet(result)
    return result
  })

  await cdp.send('Browser.close').catch(() => {})
  socket.close()
}


try {
  await main()
  await writeFile(output + '/results.json', JSON.stringify(results, null, 2) + '\n', { flags: 'wx' })
} catch (error) {
  console.error(error.stack)
  process.exitCode = 1
} finally {
  cdp?.socket.close()
  for (const proc of children.reverse()) {
    if (proc.exitCode !== null || proc.signalCode !== null) continue
    const complete = once(proc, 'exit')
    proc.kill()
    await complete
  }
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  reports.end()
}
