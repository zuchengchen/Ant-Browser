import { readChatGPTRebind } from './stage.js'
import { runChatGPTRebind, steps } from './run.js'

const mailboxLabel = document.getElementById('mailbox')
const stepsList = document.getElementById('steps')
const status = document.getElementById('status')
const start = document.getElementById('start')
const showChatGPT = document.getElementById('show-chatgpt')
let running = false

function render(payload) {
  const mailbox = payload?.mailbox
  const current = payload?.status || {}
  mailboxLabel.textContent = mailbox?.outlookEmail
    ? `Outlook 邮箱 ${mailbox.outlookEmail}${mailbox.emailCodeURL ? '' : '（无接码地址）'}`
    : '未同步 Outlook 邮箱'
  const items = payload?.steps || []
  stepsList.replaceChildren(...items.map(([id, label]) => {
    const item = document.createElement('li')
    item.textContent = label
    const order = items.map(step => step[0])
    const currentIndex = current.step === 'done' ? order.length : order.indexOf(current.step)
    const index = order.indexOf(id)
    item.dataset.state = current.step === 'error' && id === current.step ? 'active' : index < currentIndex ? 'done' : index === currentIndex ? 'active' : ''
    return item
  }))
  status.textContent = current.message || '请点击「开始换绑」，或使用工具栏中的「换绑 Outlook」图标。'
  start.hidden = running || ['account', 'verify', 'login', 'billing', 'sessions', 'apps', 'sync'].includes(current.step)
  start.disabled = running || !mailbox?.outlookEmail
  showChatGPT.hidden = !['account', 'verify', 'login', 'billing', 'sessions', 'apps', 'sync', 'error'].includes(current.step)
}

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'chatgpt-rebind-status') render(message)
  if (message?.type === 'chatgpt-rebind-start') void begin()
})

async function loadMailboxView() {
  const stored = await chrome.storage.session.get(['antChatGPTRebindStatus', 'antChatGPTRebind'])
  const mailbox = stored.antChatGPTRebind || stored.antChatGPTRebindStatus?.mailbox
  const payload = stored.antChatGPTRebindStatus || {}
  payload.mailbox = mailbox
  if (mailbox && (!payload.status || /尚未同步 Outlook 邮箱/.test(payload.status.message || ''))) {
    payload.status = {}
    await chrome.storage.session.remove('antChatGPTRebindStatus').catch(() => {})
  }
  render(payload)
  if (location.hash === '#run' && mailbox?.outlookEmail && !running) void begin()
}

chrome.storage.session.onChanged.addListener(changes => {
  if (changes.antChatGPTRebind || changes.antChatGPTRebindStatus) void loadMailboxView()
})
void loadMailboxView()

async function publish(mailbox, current) {
  render({ mailbox, status: current, steps })
  await chrome.runtime.sendMessage({ type: 'chatgpt-rebind-status', mailbox, status: current }).catch(() => {})
}

async function begin() {
  if (running) return
  running = true
  start.disabled = true
  const mailbox = await readChatGPTRebind()
  try {
    if (!mailbox) {
      await publish(null, { step: 'error', message: '实例尚未同步 Outlook 邮箱。请从 KeyPouch 创建并打开此实例，关闭后重新打开本页。' })
      return
    }
    await publish(mailbox, { step: 'account', message: '正在开始换绑。' })
    const windowId = (await chrome.windows.getCurrent()).id
    await runChatGPTRebind({
      api: chrome, windowId, mailbox,
      onStatus: current => publish(mailbox, current),
    })
  } catch (error) {
    await publish(mailbox, { step: 'error', message: error.message || String(error) })
  } finally {
    running = false
    start.disabled = false
  }
}

start.addEventListener('click', () => { void begin() })

showChatGPT.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'chatgpt-rebind-focus' })
})
