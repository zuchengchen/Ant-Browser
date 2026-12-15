import {
  readChatGPTRebind, rebindKey, rebindMailboxView, rebindOutlookEmailKey, rebindStatusKey, sameEmailAddress,
} from './stage.js'
import { isChatGPTRebindTab, runChatGPTRebind, steps } from './run.js'

const versionLabel = document.getElementById('version')
const mailboxLabel = document.getElementById('mailbox')
const stepsList = document.getElementById('steps')
const status = document.getElementById('status')
const start = document.getElementById('start')
const accountSettings = document.getElementById('account-settings')
const showChatGPT = document.getElementById('show-chatgpt')
let running = false
let displayed = { outlookEmail: '', mailbox: null }
let readNumber = 0

function pluginVersion() {
  return chrome.runtime.getManifest?.()?.version || ''
}

function render(view, current = {}, items = []) {
  displayed = view
  if (versionLabel) versionLabel.textContent = pluginVersion()
  mailboxLabel.textContent = view.outlookEmail
    ? `Outlook 邮箱 ${view.outlookEmail}${view.mailbox && !view.mailbox.emailCodeURL ? '（无接码地址）' : ''}`
    : '未同步 Outlook 邮箱'
  stepsList.replaceChildren(...items.map(([id, label]) => {
    const item = document.createElement('li')
    item.textContent = label
    const order = items.map(step => step[0])
    const currentIndex = current.step === 'done' ? order.length : Math.max(0, order.indexOf(current.step))
    const index = order.indexOf(id)
    item.dataset.state = index < currentIndex ? 'done' : index === currentIndex ? 'active' : ''
    return item
  }))
  if (!view.outlookEmail) {
    status.textContent = '请在 KeyPouch 的对应记录中点击「创建并打开」，同步此实例的 Outlook 邮箱。'
  } else if (!view.mailbox) {
    status.textContent = '请在 ChatGPT 账号设置中手动换绑到上面的 Outlook 邮箱。'
  } else {
    status.textContent = current.message || '请点击「开始换绑」，或使用工具栏中的「换绑 Outlook」图标。'
  }
  const activeStep = ['login', 'account', 'verify', 'sync', 'relogin', 'billing', 'sessions', 'apps'].includes(current.step)
  start.hidden = !view.mailbox || running || (activeStep && !current.failed)
  start.disabled = !view.mailbox || running
  accountSettings.hidden = !view.outlookEmail || Boolean(view.mailbox)
  showChatGPT.hidden = !view.mailbox || (!activeStep && current.step !== 'error')
}

async function loadMailboxView() {
  const number = ++readNumber
  const stored = await chrome.storage.session.get([rebindKey, rebindOutlookEmailKey, rebindStatusKey]).catch(() => ({}))
  if (number !== readNumber) return
  const view = rebindMailboxView(stored)
  const previous = stored[rebindStatusKey]
  if (view.mailbox && sameEmailAddress(view.outlookEmail, previous?.outlookEmail || previous?.mailbox?.outlookEmail)
      && previous.status && !/尚未同步 Outlook 邮箱/.test(previous.status.message || '')) {
    render(view, previous.status, previous.steps)
  } else {
    render(view)
  }
}

chrome.storage.session.onChanged.addListener(changes => {
  if (changes[rebindKey] || changes[rebindOutlookEmailKey] || changes[rebindStatusKey]) void loadMailboxView()
})
void loadMailboxView()

async function consumeToolbarClick() {
  const hash = location.hash
  if (hash !== '#run' && !hash.startsWith('#run=')) return
  history.replaceState(null, '', location.href.split('#')[0])
  if (hash === '#run') return
  const claimed = await chrome.runtime.sendMessage({
    type: 'chatgpt-rebind-claim-click', token: hash.slice('#run='.length),
  }).catch(() => '')
  const email = typeof claimed === 'string' ? claimed : claimed?.email
  if (email) void begin(email, claimed?.tabId)
}
window.addEventListener('hashchange', () => { void consumeToolbarClick() })
void consumeToolbarClick()

async function publish(mailbox, current) {
  if (displayed.mailbox && sameEmailAddress(displayed.outlookEmail, mailbox.outlookEmail)) {
    render(displayed, current, steps)
  }
  await chrome.runtime.sendMessage({
    type: 'chatgpt-rebind-status', outlookEmail: mailbox.outlookEmail, status: current,
  }).catch(() => {})
}

async function waitForMailbox(expectedEmail, timeout = 8000) {
  const deadline = Date.now() + timeout
  while (Date.now() <= deadline) {
    const mailbox = await readChatGPTRebind()
    if (mailbox && sameEmailAddress(expectedEmail, mailbox.outlookEmail)) return mailbox
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return readChatGPTRebind()
}

async function begin(expectedEmail, sourceTabId) {
  if (running || !expectedEmail) return
  running = true
  start.hidden = true
  start.disabled = true
  let mailbox = await waitForMailbox(expectedEmail)
  try {
    if (!mailbox || !sameEmailAddress(expectedEmail, mailbox.outlookEmail)) return
    const windowId = (await chrome.windows.getCurrent()).id
    const self = await chrome.tabs.getCurrent().catch(() => null)
    if (self?.id && sourceTabId === self.id) sourceTabId = undefined
    if (!Number.isInteger(sourceTabId)) {
      const listed = await chrome.tabs.query({ windowId })
      const chat = listed.find(tab => tab.id !== self?.id && isChatGPTRebindTab(tab.url || tab.pendingUrl || ''))
      sourceTabId = chat?.id
    }
    let lastError
    let lastStatus = { step: 'account' }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        lastStatus = { step: 'account', message: attempt ? '正在继续换绑。' : '正在开始换绑。' }
        await publish(mailbox, lastStatus)
        await runChatGPTRebind({
          api: chrome, windowId, mailbox, sourceTabId,
          onStatus: current => {
            lastStatus = current
            return publish(mailbox, current)
          },
        })
        lastError = null
        break
      } catch (error) {
        lastError = error
        lastStatus = { step: lastStatus.step || 'relogin', message: error.message || String(error), failed: true }
        await publish(mailbox, lastStatus)
        if (error.pauseRebind) break
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1200))
      }
    }
    if (lastError) {
      lastStatus = { step: lastStatus.step || 'relogin', message: lastError.message || String(lastError), failed: true }
      await publish(mailbox, lastStatus)
    }
  } finally {
    running = false
    await loadMailboxView()
  }
}

start.addEventListener('click', () => { void begin(displayed.outlookEmail) })

showChatGPT.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'chatgpt-rebind-focus' })
})
