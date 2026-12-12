import { readChatGPTEmailSetup, setupKey, setupStatusKey, sameEmailAddress } from './stage.js'
import { steps } from './run.js'

const versionLabel = document.getElementById('version')
const accountLabel = document.getElementById('account')
const stepsList = document.getElementById('steps')
const status = document.getElementById('status')
const start = document.getElementById('start')
const showChatGPT = document.getElementById('show-chatgpt')
let running = false
let displayed = null
let readNumber = 0

function pluginVersion() {
  return chrome.runtime.getManifest?.()?.version || ''
}

function render(record, current = {}, items = []) {
  displayed = record
  if (versionLabel) versionLabel.textContent = pluginVersion()
  accountLabel.textContent = record ? `登录邮箱 ${record.email}` : '未同步原始信息'
  stepsList.replaceChildren(...items.map(([id, label]) => {
    const item = document.createElement('li')
    item.textContent = label
    const order = items.map(step => step[0])
    const currentIndex = current.step === 'done' ? order.length : Math.max(0, order.indexOf(current.step))
    const index = order.indexOf(id)
    item.dataset.state = index < currentIndex ? 'done' : index === currentIndex ? 'active' : ''
    return item
  }))
  if (!record) {
    status.textContent = '请在 KeyPouch 对应记录中点击「Ant」，同步此实例的原始信息后再试。'
  } else {
    status.textContent = current.message || '请点击「开始登录并设密」，或使用工具栏中的「GPT 邮箱登录」图标。'
  }
  const activeStep = ['login', 'verify', 'password', 'totp', 'sync', 'sessions', 'apps'].includes(current.step)
  if (current.step === 'done' || current.failed) running = false
  else if (activeStep) running = true
  start.hidden = !record || running || (activeStep && !current.failed)
  start.disabled = !record || running
  showChatGPT.hidden = !record || (!activeStep && current.step !== 'error')
}

async function loadRecordView() {
  const number = ++readNumber
  const stored = await chrome.storage.session.get([setupKey, setupStatusKey]).catch(() => ({}))
  if (number !== readNumber) return
  const record = await readChatGPTEmailSetup()
  const previous = stored[setupStatusKey]
  if (record && sameEmailAddress(record.email, previous?.email || previous?.record?.email)
      && previous.status && !/未同步原始信息/.test(previous.status.message || '')) {
    render(record, previous.status, previous.steps)
  } else {
    render(record)
  }
}

chrome.storage.session.onChanged.addListener(changes => {
  if (changes[setupKey] || changes[setupStatusKey]) void loadRecordView()
})
void loadRecordView()

async function publish(record, current) {
  await chrome.runtime.sendMessage({
    type: 'chatgpt-email-setup-status', email: record.email, record, status: current, steps,
  }).catch(() => {})
}

async function ensureRunner(windowId) {
  const runnerURL = chrome.runtime.getURL('runner.html')
  const existing = (await chrome.tabs.query({ url: runnerURL }))[0]
    || (await chrome.tabs.query({})).find(item => (item.url || '').startsWith(runnerURL))
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { autoDiscardable: false, active: false }).catch(() => {})
    return existing.id
  }
  const created = await chrome.tabs.create({
    windowId: Number.isInteger(windowId) ? windowId : undefined,
    url: runnerURL,
    active: false,
  })
  if (created?.id) await chrome.tabs.update(created.id, { autoDiscardable: false, active: false }).catch(() => {})
  return created?.id
}

async function begin(email, sourceTabId) {
  if (running) return
  const record = await readChatGPTEmailSetup()
  if (!record || !sameEmailAddress(email, record.email)) return
  running = true
  render(record, { step: 'login', message: '正在后台开始 GPT 邮箱登录。' }, steps)
  await publish(record, { step: 'login', message: '正在后台开始 GPT 邮箱登录。' })
  const tab = await chrome.tabs.getCurrent()
  const windowId = tab?.windowId
  await ensureRunner(windowId)
  let sent = false
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    sent = await chrome.runtime.sendMessage({
      type: 'chatgpt-email-setup-start',
      email,
      windowId,
      sourceTabId,
    }).catch(() => false)
    if (sent) break
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  if (!sent) {
    sent = await chrome.runtime.sendMessage({
      type: 'chatgpt-email-setup-request-start',
      email,
      windowId,
      sourceTabId,
    }).catch(() => false)
  }
  if (!sent) {
    running = false
    const failed = { step: 'login', message: '未能在后台启动 GPT 邮箱登录。', failed: true }
    render(record, failed, steps)
    await publish(record, failed)
  }
}

start.addEventListener('click', () => {
  if (displayed?.email) void begin(displayed.email)
})
showChatGPT.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'chatgpt-email-setup-focus' }).catch(() => {})
})

async function consumeToolbarClick() {
  const hash = location.hash
  if (hash !== '#run' && !hash.startsWith('#run=')) return
  history.replaceState(null, '', location.href.split('#')[0])
  if (hash === '#run') return
  const claimed = await chrome.runtime.sendMessage({
    type: 'chatgpt-email-setup-claim-click', token: hash.slice('#run='.length),
  }).catch(() => '')
  const email = typeof claimed === 'string' ? claimed : claimed?.email
  if (email) void begin(email, claimed?.tabId)
}
window.addEventListener('hashchange', () => { void consumeToolbarClick() })
void consumeToolbarClick()
