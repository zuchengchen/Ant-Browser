import {
  readChatGPTRebind, rebindKey, rebindMailboxView, rebindOutlookEmailKey, rebindStatusKey, sameEmailAddress, withRebindTask,
} from './stage.js'
import { runChatGPTRebind, steps } from './run.js'

const versionLabel = document.getElementById('version')
const mailboxLabel = document.getElementById('mailbox')
const stepsList = document.getElementById('steps')
const status = document.getElementById('status')
const start = document.getElementById('start')
const accountSettings = document.getElementById('account-settings')
const showChatGPT = document.getElementById('show-chatgpt')
let running = false
let watchingOwner = false
let displayed = { outlookEmail: '', mailbox: null }
let readNumber = 0
let taskTabId

function pluginVersion() {
  return chrome.runtime.getManifest?.()?.version || ''
}

function render(view, current = {}, items = [], busy = running) {
  displayed = view
  taskTabId = current.tabId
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
  start.hidden = start.disabled = !view.mailbox || busy
  accountSettings.hidden = !view.outlookEmail || Boolean(view.mailbox)
  showChatGPT.hidden = !view.mailbox || !Number.isInteger(taskTabId) || current.step === 'done'
}

function watchOwner() {
  if (watchingOwner) return
  watchingOwner = true
  void navigator.locks.request(rebindKey, { mode: 'shared' }, () => {}).then(() => {
    watchingOwner = false
    return loadMailboxView()
  })
}

async function loadMailboxView() {
  if (running) return
  const number = ++readNumber
  const [stored, { held }] = await Promise.all([
    chrome.storage.session.get([rebindKey, rebindOutlookEmailKey, rebindStatusKey]).catch(() => ({})),
    navigator.locks.query(),
  ])
  const busy = held.some(lock => lock.name === rebindKey && lock.mode === 'exclusive')
  if (number !== readNumber) return
  const view = rebindMailboxView(stored)
  const previous = stored[rebindStatusKey]
  if (busy) watchOwner()
  if (view.mailbox && sameEmailAddress(view.outlookEmail, previous?.outlookEmail || previous?.mailbox?.outlookEmail)
      && previous.status && !/尚未同步 Outlook 邮箱/.test(previous.status.message || '')) {
    const current = previous.status
    if (!busy && !current.failed && steps.some(([id]) => id === current.step)) {
      render(view, { ...current, message: '上次换绑已中断，请核对当前账号，再决定是否重新开始。' }, previous.steps)
    } else {
      render(view, current, previous.steps, busy)
    }
  } else {
    render(view, busy ? { message: '此实例的另一个面板正在换绑。' } : {}, [], busy)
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
  if (email) void begin(email)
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

async function begin(expectedEmail) {
  if (running || !expectedEmail) return
  running = true
  start.hidden = true
  start.disabled = true
  try {
    await withRebindTask(async () => {
      const mailbox = await waitForMailbox(expectedEmail)
      if (!mailbox || !sameEmailAddress(expectedEmail, mailbox.outlookEmail)) return
      const self = await chrome.tabs.getCurrent()
      const windowId = self?.windowId
      if (!Number.isInteger(windowId)) return
      let lastError
      let lastStatus = { step: 'account' }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          lastStatus = { step: 'account', message: attempt ? '正在继续换绑。' : '正在开始换绑。' }
          await publish(mailbox, lastStatus)
          await runChatGPTRebind({
            windowId, mailbox,
            onStatus: current => {
              lastStatus = current
              return publish(mailbox, current)
            },
          })
          lastError = null
          break
        } catch (error) {
          lastError = error
          lastStatus = { ...lastStatus, message: error.message || String(error), failed: true, tabId: error.tabId ?? lastStatus.tabId }
          await publish(mailbox, lastStatus)
          if (error.pauseRebind) break
          if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1200))
        }
      }
      if (lastError) {
        lastStatus = { ...lastStatus, step: lastStatus.step || 'relogin', message: lastError.message || String(lastError), failed: true }
        await publish(mailbox, lastStatus)
      }
    })
  } finally {
    running = false
    await loadMailboxView()
  }
}

start.addEventListener('click', () => { void begin(displayed.outlookEmail) })

showChatGPT.addEventListener('click', async event => {
  if (!event.isTrusted || !Number.isInteger(taskTabId)) return
  const shown = await chrome.runtime.sendMessage({ type: 'chatgpt-rebind-focus', tabId: taskTabId }).catch(() => false)
  if (!shown) status.textContent = '当前待处理页面已关闭或已离开 ChatGPT。'
})
