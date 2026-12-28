// Run against an isolated, signed-out desktop bridge and the current frontend/dist.
// The browser never receives the bridge URL. Native calls unrelated to Key are
// fixtures for navigation checks only. No profiles or host services are started.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const [siteArg, bridgeArg, outDir, username, keyArg] = process.argv.slice(2)
const password = process.env.TEST_LOGIN_PASSWORD
if (!siteArg || !bridgeArg || !outDir || !keyArg || !username || !password) {
  throw new Error('需要静态页地址、测试桥地址、结果目录、用户名、本机 Key 服务地址和 TEST_LOGIN_PASSWORD')
}
const loopback = value => {
  const url = new URL(value)
  assert.ok(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && !url.username && !url.password, '验收仅支持本机隔离 HTTP 服务')
  return url
}
const site = loopback(siteArg)
const bridge = loopback(bridgeArg)
const keySite = loopback(keyArg)
const keyRoot = resolve(process.env.KEYPOUCH_DIR || '../KeyPouch')
const { chromium } = createRequire(resolve(keyRoot, 'package.json'))('playwright')
const dist = resolve(process.env.ANT_DIST || 'frontend/dist')
const tag = randomUUID().slice(0, 8)
const draftName = 'draft-' + tag + '@'
const account = 'ui-' + tag + '@example.org'
const secret = 'Sample-' + randomUUID()
const report = {
  passed: false,
  started: new Date().toISOString(),
  scope: 'Ant 和 Key 构建页面、真实 KeyDesktop 本地同步与原生事件。其他 Ant API 用空配置模拟，仅验证原导航和页面交互。',
  transfers: [], events: [],
  cases: [],
  calls: [],
  screenshots: [],
  assets: [],
  browserErrors: [],
}
await mkdir(outDir, {recursive: true})
const reportPath = resolve(outDir, 'desktop-ui.json')
await writeFile(reportPath, JSON.stringify(report), {flag: 'wx'})
const hash = data => createHash('sha256').update(data).digest('hex')
let browser, page, web
let stage = '初始化'
const steps = []
function check(name, run) { steps.push({name, run}) }
const id = key => page.getByTestId(key)
const click = async key => id(key).click()
const nav = async path => {
  await page.locator('aside a[href="' + path + '"]').first().click()
  await page.waitForURL(location => location.pathname === path)
}
const row = () => id('record-row').filter({has: page.getByText(account, {exact: false})})
const visible = locator => locator.waitFor({state: 'visible'})
const hidden = locator => locator.waitFor({state: 'hidden'})
const textIncludes = async (locator, expected) => visible(locator.filter({hasText: expected}))
const frame = async () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
const shot = async (label, target = page) => {
  const {width, height} = target.viewportSize()
  const name = 'desktop-ui-' + label + '-' + width + 'x' + height + '.png'
  await frame()
  const data = await target.screenshot({
    path: resolve(outDir, name),
    animations: 'disabled',
    maskColor:'#a0acbd',
    mask: [target.locator('input[type="password"], [data-testid*="password"], #record-form input, textarea, [data-testid="conflict-dialog"] .diff, .secret-row .value, .totp .code')],
  })
  assert.equal(data.readUInt32BE(16), width)
  assert.equal(data.readUInt32BE(20), height)
  report.screenshots.push({name, width, height, sha256:hash(data)})
}
const assertNoSecret = async (target = page) => {
  const safe = await target.evaluate(([sample, auth]) => {
    const shown = [document.body.innerText, ...Array.from(document.querySelectorAll('[title]'), el => el.title)].join('\n')
    return !shown.includes(sample) && (auth.length < 8 || !shown.includes(auth))
      && ![JSON.stringify(localStorage), JSON.stringify(sessionStorage)].some(storage => storage.includes(sample))
  }, [secret, password])
  assert.ok(safe, '界面或浏览器存储中出现了敏感值')
}

async function launch() {
  const manifest = JSON.parse(await readFile(resolve(dist, '../package.json'), 'utf8'))
  const expected = await readFile(resolve(dist, 'index.html'))
  report.dist = {version: manifest.version, index: hash(expected)}
  browser = await chromium.launch({headless:true, args:['--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync']})
  report.browser = browser.version()
  page = await browser.newPage({viewport:{width:1366, height:768}, serviceWorkers:'block'})
  page.setDefaultTimeout(12000)
  page.on('pageerror', e => report.browserErrors.push({stage, name:e.name}))
  page.on('console', msg => {
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource:')) {
      report.browserErrors.push({stage, name:'console.error', fingerprint:hash(msg.text())})
    }
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== site.origin || route.request().method() !== 'GET') return route.abort()
    return route.continue()
  })
  const frontendAssets = []
  page.on('response', response => {
    const {pathname} = new URL(response.url())
    if (!/^\/assets\/[\w.-]+\.(css|js)$/.test(pathname)) return
    frontendAssets.push((async () => {
      const live = await response.body()
      const local = await readFile(resolve(dist, '.' + pathname))
      report.assets.push({pathname, sha256:hash(live), match:live.equals(local)})
    })().catch(() => { report.assets.push({pathname, match:false}) }))
  })
  const send = async (method, args = []) => {
    const response = await fetch(bridge, {method:'POST', redirect:'error', signal:AbortSignal.timeout(12000),
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({method, args})})
    if (!response.ok) throw new Error('本地测试桥通信失败')
    return response.json()
  }
  await page.exposeBinding('__desktopEvents', async ({frame}) => {
    assert.ok(frame === page.mainFrame() && new URL(frame.url()).origin === site.origin)
    const {result} = await send('events')
    for (const {name} of result) report.events.push({name, at:new Date().toISOString()})
    return result
  })
  await page.exposeBinding('__desktopBridge', async ({frame}, method, args) => {
    assert.ok(frame === page.mainFrame() && new URL(frame.url()).origin === site.origin)
    assert.match(method, /^KeyDesktop[A-Za-z]+$/)
    const started = performance.now()
    const call = {stage, method, at:new Date().toISOString()}
    if (method === 'KeyDesktopRequest') {
      call.verb = args[0]
      call.path = args[1].split('?')[0].replace(/\/drafts\/.+/, '/drafts/:id')
    }
    if (method === 'KeyDesktopControl') call.action = args[0]
    report.calls.push(call)
    const payload = await send(method, args)
    call.ms = Math.round(performance.now() - started)
    call.status = payload.result?.status ?? 200
    if (payload.error || !Object.hasOwn(payload, 'result')) {
      call.error = true
      throw new Error('本地测试桥调用失败')
    }
    return payload.result
  })
  await page.addInitScript(({version}) => {
    const events = new Map()
    const on = (name, cb) => {
      if (!events.has(name)) events.set(name, new Set())
      events.get(name).add(cb)
      return () => events.get(name)?.delete(cb)
    }
    const emit = (name, data) => events.get(name)?.forEach(cb => cb(data))
    window.runtime = {
      EventsOn:on, EventsOnMultiple:on, EventsOff:name => events.delete(name),
      Environment:async () => ({platform:'linux'}), ClipboardSetText:async () => true,
    }
    const fixtures = {
      IsAppReady:true, GetAppConfig:{version}, GetAppUpdatePreferences:{channel:'stable'},
      GetKeyPouchSettings:{siteUrl:'http://127.0.0.1/'}, GetKeyPouchGPTLoginProfile:'',
      GetMofaSettings:{siteUrl:'', username:''}, GetLogLevel:'info',
      GetAutomationState:{settings:{nodeSource:'system',systemNodePath:''}, scripts:[]},
      GetLaunchServerInfo:{preferredPort:19876, ready:false, baseUrl:'http://127.0.0.1:19876'},
      GetBrowserSettings:{defaultConnectorType:'xray', defaultStartUrls:[], defaultFingerprintArgs:[], defaultLaunchArgs:[], userDataRoot:'data'}, BrowserProxyCoreStatus:{},
      BrowserCoreExtendedInfo:[], GetAppLogs:[], BackupListLocalBackups:[],
    }
    const app = new Proxy({}, {get(target, method) {
      if (typeof method !== 'string' || method === 'then') return undefined
      if (!method.startsWith('KeyDesktop')) return async () => fixtures[method] ?? (method.includes('List') ? [] : undefined)
      return (...args) => {
        if (method === 'KeyDesktopRequest' && args[0] === 'PUT' && args[1].startsWith('/api/drafts/')) {
          // Fault injection at the Wails boundary. Simulate a corrupt write
          // and let the real draft validation reject it without touching the form.
          if (window.rejectDraft) args[2] = JSON.stringify({...JSON.parse(args[2]), revision:0})
          if (window.draftStart) {
            window.draftDelay = performance.now() - window.draftStart
            window.draftStart = 0
          }
        }
        return window.__desktopBridge(method, args)
      }
    }})
    window.go = {main:{App:app}}
    let pending = false
    setInterval(async () => {
      if (pending) return
      pending = true
      try {
        for (const {name, data} of await window.__desktopEvents()) emit(name, data)
      } finally { pending = false }
    }, 50)
    document.addEventListener('input', event => {
      if (event.target.dataset?.testid !== 'input-username') return
      window.draftStart = performance.now()
      window.draftDelay = undefined
    }, true)
  }, {version: manifest.version})
  const response = await page.goto(site.href)
  assert.ok(response.ok() && expected.equals(await response.body()), '静态首页与 frontend/dist 不匹配')
  await page.waitForURL(url => url.pathname === '/key')
  check('加载的脚本和样式与本次构建逐字节一致', async () => {
    await Promise.all(frontendAssets)
    assert.ok(report.assets.some(a => a.pathname.endsWith('.js')))
    assert.ok(report.assets.some(a => a.pathname.endsWith('.css')))
    assert.ok(report.assets.every(a => a.match))
    assert.ok(report.calls.length > 0 && report.calls.every(c => !c.error))
  })
}

check('未登录可进入原实例列表，返回后使用测试账号登录', async () => {
  await visible(id('login-form'))
  await page.waitForFunction(() => window.__ANT_APP_BOOTED__ === true)
  await hidden(page.locator('#dev-boot-status'))
  await shot('login')
  await nav('/browser/list')
  await visible(page.locator('main').getByText('实例列表', {exact:true}).first())
  await nav('/key')
  await id('login-username').fill(username)
  await id('login-password').fill(password)
  await click('login-submit')
  await visible(id('record-list'))
  assert.equal((await id('current-user').innerText()).trim(), username)
  await visible(id('sync-status'))
  await visible(id('group-item').first())
  assert.ok(report.calls.some(c => c.path === '/api/login' && c.verb === 'POST' && c.status === 200))
})
async function checkImportVisibility(open, dialog, field, sample, retained) {
  const editor = id(field)
  const button = name => id(dialog).getByRole('button', {name, exact:true})
  const checkText = async (shown, value) => {
    await visible(editor)
    assert.equal(await editor.evaluate(el => getComputedStyle(el).webkitTextSecurity), shown ? 'none' : 'disc', field)
    await visible(button(shown ? '隐藏内容' : '显示内容'))
    assert.ok(await editor.inputValue() === value, '切换显示或重新打开时导入原文不符')
  }
  const start = report.calls.length
  await click(open)
  await checkText(true, '')
  await editor.fill(sample)
  await checkText(true, sample)
  await button('隐藏内容').click()
  await checkText(false, sample)
  await button('显示内容').click()
  await checkText(true, sample)
  await button('隐藏内容').click()
  await page.keyboard.press('Escape')
  await hidden(id(dialog))
  await click(open)
  await checkText(true, retained ? sample : '')
  await button('取消').click()
  await hidden(id(dialog))
  assert.ok(!report.calls.slice(start).some(c => c.verb === 'POST' &&
    ['/api/records/import', '/api/outlook-mailboxes'].includes(c.path)))
}
check('分组批量导入和 OL 邮箱入库默认显示原文，手动隐藏后重开恢复明文', async () => {
  await id('group-item').first().click()
  await checkImportVisibility('open-batch-import', 'batch-import', 'batch-import-text',
    'one@example.test----sample----fixture\ntwo@example.test|sample|token|client', false)
  await click('nav-outlook-mailboxes')
  await checkImportVisibility('outlook-mailboxes-add', 'outlook-mailboxes-dialog', 'outlook-mailboxes-text',
    'mail@example.test----sample', true)
  await click('group-all')
  await visible(id('record-list'))
})
check('在独立浏览器会话中登录本机 Key 网站，建立实时通知', async () => {
  web = await browser.newPage({viewport:{width:1366, height:768}, serviceWorkers:'block'})
  web.setDefaultTimeout(12000)
  web.on('pageerror', e => report.browserErrors.push({stage, name:e.name}))
  await web.route('**/*', route => {
    const url = new URL(route.request().url())
    return url.origin === keySite.origin ? route.continue() : route.abort()
  })
  const response = await web.goto(keySite.href)
  const expected = await readFile(resolve(keyRoot, 'web/dist/index.html'))
  assert.ok(response.ok() && expected.equals(await response.body()), '网站首页与 KeyPouch/web/dist 不匹配')
  report.keyIndex = hash(expected)
  const connected = web.waitForResponse(res => new URL(res.url()).pathname === '/api/events' && res.ok())
  await web.getByTestId('login-username').fill(username)
  await web.getByTestId('login-password').fill(password)
  await web.getByTestId('login-submit').click()
  await visible(web.getByTestId('record-list'))
  await connected
  assert.equal((await web.getByTestId('current-user').innerText()).trim(), username)
  await page.bringToFront()
})
const transfer = async (direction, submit, target) => {
  assert.equal(await target.count(), 0)
  const item = {direction, started:new Date().toISOString()}
  report.transfers.push(item)
  const start = performance.now()
  await submit.click()
  await target.waitFor({state:'visible', timeout:3000})
  item.ms = Math.ceil(performance.now() - start)
  item.visible = new Date().toISOString()
  assert.ok(item.ms <= 3000, '单次提交到对端界面可见超过 3 秒')
}
const webRow = () => web.locator('[data-testid="record-row"][data-username="' + account + '"]')
const checkEditorVisibility = async shown => {
  const type = shown ? 'text' : 'password'
  await visible(id('record-form'))
  assert.equal(await id('toggle-editor-secrets').innerText(), shown ? '隐藏敏感值' : '显示敏感值')
  for (const field of ['input-password', 'input-totp', 'field-邮箱接码']) {
    assert.equal(await id(field).getAttribute('type'), type, field)
  }
  for (const field of ['record-api', 'record-payment-card', 'record-outlook-password']) {
    assert.equal(await page.locator('#' + field).getAttribute('type'), type, field)
  }
  for (const field of ['credential-import', 'record-notes', 'record-raw_info']) {
    assert.equal(await page.locator('#' + field).evaluate(el => getComputedStyle(el).webkitTextSecurity), shown ? 'none' : 'disc', field)
  }
}
check('停止输入后 500 毫秒内触发草稿写入，切页立即保存最后一次输入', async () => {
  await click('new-record')
  await checkEditorVisibility(true)
  assert.equal(await id('field-智商情况').inputValue(), '未知')
  await click('toggle-editor-secrets')
  await checkEditorVisibility(false)
  await id('input-username').fill(draftName)
  await textIncludes(id('draft-status'), '草稿已保存在本机')
  const elapsed = await page.evaluate(() => window.draftDelay)
  report.draftDelayMs = elapsed
  assert.ok(Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 500)
  await shot('editor')
  await page.evaluate(() => { window.rejectDraft = true })
  await id('input-username').fill(draftName + 'keep')
  await textIncludes(id('draft-status'), '草稿保存失败')
  assert.equal(await id('input-username').inputValue(), draftName + 'keep')
  assert.ok(report.calls.some(c => c.path === '/api/drafts/:id' && c.verb === 'PUT' && c.status === 400))
  await shot('draft-failure')
  await page.evaluate(() => { window.rejectDraft = false })
  await id('draft-status').getByRole('button', {name:'重试保存'}).click()
  await textIncludes(id('draft-status'), '草稿已保存在本机')
  await id('input-username').fill(draftName + 'partial')
  await nav('/notifications')
  await visible(page.locator('main').getByText('通知中心', {exact:true}).first())
  report.flushDelayMs = await page.evaluate(() => window.draftDelay)
  assert.ok(Number.isFinite(report.flushDelayMs) && report.flushDelayMs >= 0 && report.flushDelayMs < 400)
  const writes = report.calls.filter(c => c.path === '/api/drafts/:id' && c.verb === 'PUT' && c.status < 300)
  assert.ok(writes.length >= 3)
  await nav('/key')
  await click('open-drafts')
  await visible(id('drafts-dialog'))
  const mine = id('draft-row').filter({hasText:draftName + 'partial'})
  await visible(mine)
  await shot('drafts')
  await mine.getByTestId('restore-draft').click()
  await textIncludes(id('panel-notice'), '已恢复草稿')
  assert.equal(await id('input-username').inputValue(), draftName + 'partial')
})
check('恢复草稿默认显示全部敏感字段，可单项或统一隐藏，保存后详情恢复遮罩', async () => {
  await checkEditorVisibility(true)
  await click('generate-totp')
  await visible(id('totp-code').filter({ hasText: /^\d{6}$/ }))
  for (const key of ['toggle-totp-visibility', 'toggle-api-visibility', 'toggle-card-number', 'toggle-outlook-password']) {
    const field = page.locator('#' + await id(key).getAttribute('aria-controls'))
    await click(key)
    assert.equal(await field.getAttribute('type'), 'password')
    assert.equal(await id('input-password').getAttribute('type'), 'text')
    await click(key)
    assert.equal(await field.getAttribute('type'), 'text')
  }
  await id('input-username').fill(account)
  await id('input-password').fill(secret)
  await click('toggle-editor-secrets')
  await checkEditorVisibility(false)
  await textIncludes(id('totp-code'), '••••••')
  await click('toggle-api-visibility')
  assert.equal(await page.locator('#record-api').getAttribute('type'), 'text')
  assert.equal(await id('input-password').getAttribute('type'), 'password')
  await click('toggle-editor-secrets')
  await checkEditorVisibility(false)
  await click('toggle-editor-secrets')
  await checkEditorVisibility(true)
  assert.equal(await id('input-password').inputValue(), secret)
  await id('field-额度').fill('0')
  await id('field-Amount charged').fill('0')
  await transfer('desktop-to-web', id('save-record-top'), webRow())
  await visible(id('record-view'))
  assert.equal(await id('view-field-智商情况').innerText(), '未知')
  await visible(row())
  await visible(id('ant-create-instance'))
  await visible(row().getByTestId('record-ant'))
  await textIncludes(id('view-password'), '••••')
  await textIncludes(id('view-totp-secret'), '••••')
  await textIncludes(id('totp-code'), '••••••')
})
check('详情分组没有额外数字，保留实际零值和备注操作', async () => {
  const detail = id('record-view')
  const billing = detail.getByRole('region', {name:'账单信息'})
  for (const name of ['日期', '发票', '卡号后4位', '卡过期时间', '邮编']) {
    assert.equal(await billing.getByTestId(`view-field-${name}`).innerText(), '—', name)
  }
  assert.equal(await billing.getByTestId('view-field-Amount charged').innerText(), '0')
  assert.equal(await id('view-field-额度').innerText(), '0%')
  const groupedFields = detail.locator('.record-section .field-row > dl[data-field-role]')
  assert.equal(await groupedFields.locator('dd.note-actions').count(), 0)
  assert.deepEqual(await groupedFields.evaluateAll(fields => fields.flatMap(field =>
    Array.from(field.childNodes)
      .filter(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== '')
      .map(node => node.textContent.trim())
  )), [])
  await visible(detail.locator('dl[data-field-role="notes"] dd.note-actions').getByTestId('use-outlook-mailbox'))
  await assertNoSecret()
  await click('panel-close')
})
check('本机分组和记录详情按需请求网站批量进度与配对设备', async () => {
  const remembered = await page.evaluate(async () => {
    const bridge = window.go.main.App
    const {site} = await bridge.KeyDesktopStatus()
    const session = await bridge.KeyDesktopRequest('GET', '/api/session', '')
    const {user} = JSON.parse(session.body)
    const key = `${site}:keymemo-ant-device-${user.id}`
    const previous = localStorage.getItem(key)
    localStorage.setItem(key, 'fixture-remembered-device')
    return {key, previous}
  })
  try {
    const start = report.calls.length
    await id('group-item').first().click()
    await visible(id('refresh-all-info'))
    await visible(row())
    await row().click()
    await visible(id('record-view'))
    await visible(id('ant-create-paired-instance'))
    await frame()
    const passive = report.calls.slice(start)
    assert.ok(passive.some(c => c.verb === 'GET' && /^\/api\/records\/[0-9]+$/.test(c.path) && c.status === 200),
      '本机记录详情未实际读取')
    assert.deepEqual(passive.filter(c => c.path === '/api/records/refresh-info' || c.path?.endsWith('/ant-instance-opens') || c.path?.startsWith('/api/ant/')), [],
      '本机浏览触发了网站批量进度或配对请求')
    await click('refresh-all-progress')
    await visible(page.getByText('尚无批量更新记录', {exact:true}))
    assert.equal(report.calls.slice(start).filter(c => c.verb === 'GET' && c.path === '/api/records/refresh-info' && c.status === 200).length, 1,
      '用户主动查看网站批量进度时没有发起一次成功请求')
    await click('panel-close')
    await click('group-all')
    await visible(id('record-list'))
  } finally {
    await page.evaluate(({key, previous}) => {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
    }, remembered)
  }
})
check('网站修改同一账号，三秒内自动刷新桌面列表', async () => {
  await web.bringToFront()
  await webRow().click()
  await visible(web.getByTestId('record-view'))
  assert.equal(await web.getByTestId('view-field-智商情况').innerText(), '未知')
  await assertNoSecret(web)
  await shot('web', web)
  await web.getByTestId('edit-record').click()
  const prefix = '网站' + tag
  await web.getByTestId('input-prefix').fill(prefix)
  const start = report.events.length
  await transfer('web-to-desktop', web.getByTestId('save-record-top'), row().filter({hasText:prefix}))
  await visible(web.getByTestId('record-view'))
  assert.ok(report.events.slice(start).some(e => e.name === 'key:change'))
  await page.bringToFront()
  await assertNoSecret()
  await shot('received')
})
check('搜索命中与清空，使用键盘调整列宽和打开账号', async () => {
  await id('search').fill('absent-' + tag)
  await textIncludes(id('record-total'), '共 0 条')
  await hidden(row())
  assert.ok(await id('pick-first-records').isDisabled())
  await id('search').fill(account)
  await visible(row())
  assert.equal(await id('record-row').count(), 1)
  const separator = id('resize-username')
  const before = Number(await separator.getAttribute('aria-valuenow'))
  await separator.press('ArrowRight')
  assert.equal(Number(await separator.getAttribute('aria-valuenow')), before + 12)
  await separator.press('ArrowLeft')
  await click('clear-search')
  // The query change replaces the rows. Focus the refreshed row before pressing Enter.
  await frame()
  await row().press('Enter')
  await visible(id('record-view'))
})
for (const [width, height] of [[1200, 700], [1750, 1000], [1366, 768]]) {
  check('验证导航、账号表格、详情和弹窗 ' + width + '×' + height, async () => {
    await page.setViewportSize({width, height})
    await frame()
    for (const key of ['record-list', 'record-panel', 'search', 'sync-status', 'sidebar']) {
      const box = await id(key).boundingBox()
      assert.ok(box && box.width > 50 && box.x >= 0 && box.x + box.width <= width + 1, key + ' 水平越界')
    }
    await assertNoSecret()
    await shot('detail')
    await click('panel-close')
    await hidden(id('record-panel'))
    for (const key of ['pick-first-count', 'pick-first-records']) {
      const box = await id(key).boundingBox()
      assert.ok(box && box.width > 0 && box.x >= 0 && box.x + box.width <= width + 1, key + ' 水平越界')
    }
    await shot('list')
    await row().getByTestId('pick-row').check()
    for (const key of ['bulk-ant-open', 'bulk-outlook-mailboxes', 'bulk-group']) await visible(id(key))
    assert.equal(await id('bulk-ant-create').count(), 0)
    await click('bulk-export')
    await visible(id('batch-export'))
    await shot('batch')
    await page.keyboard.press('Escape')
    await hidden(id('batch-export'))
    await row().getByTestId('pick-row').uncheck()
    await row().press('Enter')
    await visible(id('record-view'))
  })
}
check('追加已结算并检查高亮，重新读取后跳转到该记录的版本比较', async () => {
  await click('edit-record')
  await checkEditorVisibility(true)
  assert.equal(await id('input-password').inputValue(), secret)
  await click('toggle-editor-secrets')
  await id('record-form').getByRole('button', {name:'取消', exact:true}).click()
  await textIncludes(id('view-password'), '••••')
  await click('edit-record')
  await checkEditorVisibility(true)
  const prefix = '试用已结算'
  await id('input-prefix').fill('试用')
  await click('settled-prefix-top')
  assert.equal(await id('input-prefix').inputValue(), prefix)
  assert.equal(await id('field-key是否已刷').inputValue(), '是')
  await transfer('desktop-edit-to-web', id('save-record-top'), webRow().filter({hasText:prefix}))
  await visible(id('record-view'))
  const refresh = id('view-field-key是否已刷')
  await textIncludes(refresh, '是')
  await click('edit-record')
  await id('field-key是否已刷').selectOption('否')
  await click('save-record-top')
  await textIncludes(refresh, '否')
  await click('settled-prefix-top')
  await textIncludes(refresh, '是')
  for (const name of [row().getByTestId('row-username'), id('view-username'), id('panel-title')]) {
    const mark = name.locator('mark')
    await visible(mark)
    assert.equal(await mark.textContent(), '已结算')
    assert.equal(await name.textContent(), prefix + '：' + account)
  }
  await textIncludes(webRow(), prefix)
  await click('panel-close')
  await row().click()
  await click('tab-history')
  await visible(id('history'))
  await visible(id('history').getByRole('button', {name:'显示敏感值', exact:true}))
  await assertNoSecret()
  await click('record-versions')
  await page.waitForURL(url => url.pathname === '/key/sync' && Boolean(url.searchParams.get('record')))
  const kind = page.getByLabel('历史类型')
  await visible(kind)
  assert.equal(await kind.inputValue(), 'record')
  await page.getByRole('button', {name:'比较', exact:true}).first().click()
  await visible(page.getByRole('button', {name:'返回历史'}))
  await visible(page.getByRole('button', {name:'恢复所选内容'}))
  await assertNoSecret()
  await shot('history')
})
check('同步状态跳转同步中心，检查进度、冲突、历史与安全页', async () => {
  await nav('/key')
  await click('sync-status')
  await page.waitForURL(url => url.pathname === '/key/sync')
  const center = page.getByRole('region', {name:'Key 同步中心'})
  for (const name of ['同步进度', '冲突处理', '修改历史', '本地安全']) {
    const button = center.getByRole('button', {name:new RegExp('^' + name)})
    await button.click()
    assert.equal(await button.getAttribute('aria-current'), 'page')
    await hidden(center.getByText('正在读取…', {exact:true}))
    assert.equal(await center.getByRole('alert').count(), 0)
    if (name === '同步进度') await shot('sync')
  }
  await nav('/key')
  await visible(id('record-list'))
})
check('全局搜索能找到回收站记录并恢复到原分组', async () => {
  await click('group-all')
  await id('search').fill(account)
  await row().click()
  await visible(id('record-view'))
  page.once('dialog', dialog => void dialog.accept())
  await click('delete-record')
  await hidden(id('record-panel'))
  await textIncludes(row().getByTestId('row-deleted'), '已删除')
  assert.ok(await row().getByTestId('record-ant').isDisabled())
  await click('clear-search')
  await hidden(row())
  await id('search').fill(account)
  await visible(row().getByTestId('row-deleted'))
  await click('group-deleted')
  await visible(row())
  await click('group-all')
  await visible(row().getByTestId('row-deleted'))
  await row().click()
  await visible(id('deleted-info'))
  await click('restore-record')
  await hidden(id('record-panel'))
  await visible(row())
  await hidden(row().getByTestId('row-deleted'))
  await textIncludes(row(), '试用已结算')
  await click('clear-search')
})
for (const key of ['groups', 'outlook-mailboxes', 'fields', 'business', 'users', 'account', 'status']) {
  check('Key 管理页 ' + key, async () => {
    await click('nav-' + key)
    await visible(id(key + '-page'))
    const modal = {
      groups:['open-new-group', 'create-group-dialog'],
      fields:['open-new-field', 'create-field-dialog'],
      'outlook-mailboxes':['outlook-mailboxes-add', 'outlook-mailboxes-dialog'],
    }[key]
    if (modal) {
      await click(modal[0])
      await visible(id(modal[1]))
      await shot('manage-' + key)
      await page.keyboard.press('Escape')
      await hidden(id(modal[1]))
    }
    await click('group-all')
    await visible(id('record-list'))
  })
}
const antPages = [
  ['/browser/list','实例列表'], ['/browser/automation','脚本管理'], ['/browser/cores','内核管理'],
  ['/browser/extensions','插件包管理'], ['/browser/proxy-pool','代理池配置'], ['/browser/bookmarks','默认书签'],
  ['/system/backup','备份文件'], ['/system/docs','文档目录'], ['/browser/logs','日志查看'],
  ['/notifications','通知中心'], ['/profile','关于软件'], ['/settings','系统设置'],
]
for (const [path, name] of antPages) {
  check('原 Ant 入口 ' + name + '（模拟配置）', async () => {
    await nav(path)
    await visible(page.locator('main').first().getByText(name, {exact:true}).first())
    await shot('ant-' + path.split('/').pop())
  })
}
check('系统设置切换全部主题并返回账号列表检查样式', async () => {
  for (const [theme, label] of Object.entries({dark:'深色', cream:'奶油', mint:'薄荷', ocean:'海洋', light:'浅色'})) {
    await page.getByRole('button', {name:label, exact:true}).click()
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme && localStorage.getItem('app-theme') === theme, theme)
    await nav('/key')
    await visible(id('record-list'))
    await visible(row())
    await row().press('Enter')
    await visible(id('record-view'))
    await assertNoSecret()
    for (const [width, height] of [[1200,700],[1750,1000],[1366,768]]) {
      await page.setViewportSize({width, height})
      await frame()
      await visible(id('record-panel'))
      await visible(id('record-list'))
      await shot('theme-' + theme)
    }
    if (theme !== 'light') await nav('/settings')
  }
})

try {
  await launch()
  report.expected = steps.length
  report.planned = steps.map(s => s.name)
  await writeFile(reportPath, JSON.stringify(report, null, 2))
  for (const {name, run} of steps) {
    stage = name
    const entry = {name, passed:false}
    report.cases.push(entry)
    const started = performance.now()
    try {
      await run()
      assert.equal(report.browserErrors.length, 0, '页面出现异常')
      entry.passed = true
      console.log('PASS', name)
    } finally { entry.ms = Math.round(performance.now() - started) }
  }
  assert.equal(report.transfers.length, 3)
  report.passed = report.cases.length > 0 && report.cases.length === report.expected && report.cases.every(c => c.passed)
} catch (error) {
  // Playwright messages may include element values. Emit only a code and the
  // script line. The operation trace contains paths and status codes, no bodies.
  const source = String(error.stack).split('\n').find(line => /desktop-ui\.mjs:\d+/.test(line))
  report.failure = {stage, name:error.name, code:error.code, source:source?.match(/desktop-ui\.mjs:\d+(:\d+)?/)?.[0]}
  console.error('FAIL', report.failure)
  if (page && !page.isClosed()) await shot('failure').catch(() => {})
  process.exitCode = 1
} finally {
  await browser?.close()
  report.finished = new Date().toISOString()
  report.count = report.cases.filter(c => c.passed).length
  await writeFile(reportPath, JSON.stringify(report, null, 2))
  if (!report.passed) process.exitCode = 1
}
