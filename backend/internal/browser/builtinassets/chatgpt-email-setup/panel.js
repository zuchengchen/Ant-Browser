import { normalizeSetupRecord, readChatGPTEmailSetup, stageChatGPTEmailSetup, setupKey, setupStatusKey, sameEmailAddress } from './stage.js'
import { fetchLocalChatGPTEmailSetup } from './sync.js'
import { runChatGPTEmailSetup, steps, releaseChatGPTEmailSetupPanel, restoreChatGPTEmailSetupPanel } from './run.js'

const versionLabel = document.getElementById('version')
const accountLabel = document.getElementById('account')
const stepsList = document.getElementById('steps')
const status = document.getElementById('status')
const start = document.getElementById('start')
const showChatGPT = document.getElementById('show-chatgpt')
let running = false
let watching = false
let displayedEmail = ''
let readNumber = 0

function pluginVersion() {
  return chrome.runtime.getManifest?.()?.version || ''
}

function render(record, current = {}, busy = false) {
  displayedEmail = record?.email || ''
  if (versionLabel) versionLabel.textContent = pluginVersion()
  accountLabel.textContent = record ? `登录邮箱 ${record.email}` : '未找到本机原始信息'
  const items = current.step ? steps : []
  const currentIndex = current.step === 'done' ? items.length : items.findIndex(([id]) => id === current.step)
  stepsList.replaceChildren(...items.map(([, label], index) => {
    const item = document.createElement('li')
    item.textContent = label
    item.dataset.state = index < currentIndex ? 'done' : index === currentIndex ? 'active' : ''
    return item
  }))
  if (!record) {
    status.textContent = '本机账号列表或实例缓存中没有可用的邮箱|密码|令牌|客户端 ID。请先解锁账号列表，确认该实例已绑定对应记录。'
  } else {
    status.textContent = current.message || '请点击「开始登录并设密」，或使用工具栏中的「GPT 邮箱登录」图标。'
  }
  start.hidden = start.disabled = !record || busy
  showChatGPT.hidden = !record || !current.step || current.step === 'done'
}

// The owning document releases its lock even if the tab closes before publishing a result.
function watchOwner() {
  if (watching) return
  watching = true
  void navigator.locks.request(setupKey, { mode: 'shared' }, () => {}).then(() => {
    watching = false
    return loadRecordView()
  })
}

function sameRecord(record, progress) {
  return record && sameEmailAddress(record.email, progress?.email)
    && record.site === progress.site && record.recordId === progress.recordId
}

async function loadRecordView(unsaved) {
  if (running) return
  const number = ++readNumber
  const [stored, { held }] = await Promise.all([
    chrome.storage.session.get([setupKey, setupStatusKey]).catch(() => null),
    navigator.locks.query(),
  ])
  if (number !== readNumber) return
  if (!stored) {
    render(null)
    accountLabel.textContent = ''
    status.textContent = '暂时无法读取插件状态，请重新打开面板。'
    return
  }
  let record = normalizeSetupRecord(stored[setupKey] || {})
  if (!record) {
    record = await readChatGPTEmailSetup()
    if (!record) {
      status.textContent = '正在从本机读取原始信息…'
      record = await fetchLocalChatGPTEmailSetup()
    }
    if (record) await stageChatGPTEmailSetup(record)
    if (number !== readNumber) return
  }
  const previous = stored[setupStatusKey]
  const busy = held.some(lock => lock.name === setupKey && lock.mode === 'exclusive')
  if (busy) watchOwner()
  if (!busy && sameRecord(record, unsaved)) {
    render(record, { ...unsaved.status, message: unsaved.status.message + ' 本次进度未保存。' })
    return
  }
  // Older versions saved only an email. Don't attribute their results to a specific record.
  if (!busy && record && sameEmailAddress(record.email, previous?.email)
      && previous.site === undefined && previous.recordId === undefined
      && !previous.status?.failed && steps.some(([id]) => id === previous.status?.step)) {
    render(record, { message: '旧版面板的操作已中断。请先核对账号当前状态。' })
    return
  }
  const current = sameRecord(record, previous) ? previous.status : null
  if (!current || /未找到本机原始信息|未同步原始信息/.test(current.message || '')) {
    render(record, busy ? { message: '另一个面板正在运行。' } : {}, busy)
    return
  }
  if (!busy && !current.failed && steps.some(([id]) => id === current.step)) {
    render(record, { step: current.step, message: '上次操作已中断。请先核对账号当前状态，再决定是否重新开始。' })
    return
  }
  render(record, current, busy)
}

chrome.storage.session.onChanged.addListener(changes => {
  if (changes[setupKey] || changes[setupStatusKey]) void loadRecordView()
})
void loadRecordView()

async function runInPanel(record, sourceTabId) {
  const { email, site, recordId } = record
  let current
  let published = Promise.resolve()
  function onStatus(next) {
    current = next
    render(record, next, true)
    const progress = { email, site, recordId, status: next }
    published = published.then(() => chrome.storage.session.set({ [setupStatusKey]: progress })).catch(() => progress)
    return published
  }
  await onStatus({ step: 'login', message: '正在开始 GPT 邮箱登录。' })
  try {
    const tab = await chrome.tabs.getCurrent()
    await runChatGPTEmailSetup({
      api: chrome, windowId: tab?.windowId, record, sourceTabId, onStatus,
    })
  } catch (error) {
    onStatus({ step: current.step, message: error.message || String(error), failed: true })
  }
  return published
}

async function begin(email, sourceTabId) {
  if (running) return
  running = true
  ++readNumber
  let unsaved
  try {
    unsaved = await navigator.locks.request(setupKey, { ifAvailable: true }, async lock => {
      if (!lock) return
      let record = await readChatGPTEmailSetup()
      const fresh = await fetchLocalChatGPTEmailSetup(email)
      if (fresh && sameEmailAddress(email, fresh.email)) {
        record = {
          ...record,
          ...fresh,
          totpSecret: fresh.totpSecret || record?.totpSecret || '',
          rawInfo: fresh.rawInfo || record?.rawInfo || '',
        }
        await stageChatGPTEmailSetup(record)
      }
      if (record && sameEmailAddress(email, record.email)) return runInPanel(record, sourceTabId)
    })
  } finally {
    running = false
    await loadRecordView(unsaved)
  }
}

start.addEventListener('click', () => {
  if (displayedEmail) void begin(displayedEmail)
})
async function requestChatGPTFocus() {
  releaseChatGPTEmailSetupPanel()
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await chrome.runtime.sendMessage({ type: 'chatgpt-email-setup-focus' })
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  }
}

showChatGPT.addEventListener('click', () => {
  void requestChatGPTFocus()
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') restoreChatGPTEmailSetupPanel()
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
