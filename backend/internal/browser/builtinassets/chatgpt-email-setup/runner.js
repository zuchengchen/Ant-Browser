import { runChatGPTEmailSetup, steps } from './run.js'
import { readChatGPTEmailSetup, sameEmailAddress } from './stage.js'

const startType = 'chatgpt-email-setup-start'
let running = false

async function publish(record, current) {
  await chrome.runtime.sendMessage({
    type: 'chatgpt-email-setup-status', email: record.email, record, status: current, steps,
  }).catch(() => {})
}

async function begin({ email, windowId, sourceTabId }) {
  if (running || !email || !Number.isInteger(windowId)) return false
  running = true
  try {
    const record = await readChatGPTEmailSetup()
    if (!record || !sameEmailAddress(email, record.email)) return false
    await publish(record, { step: 'login', message: '正在后台开始 GPT 邮箱登录。' })
    await runChatGPTEmailSetup({
      api: chrome, windowId, record, sourceTabId,
      onStatus: current => publish(record, current),
    })
    await publish(record, { step: 'done', message: '已登录 ChatGPT，并更新 KeyPouch 的密码和 2FA。' })
    return true
  } catch (error) {
    const record = await readChatGPTEmailSetup()
    if (record) await publish(record, { step: 'login', message: error.message || String(error), failed: true })
    return false
  } finally {
    running = false
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== startType) return
  if (sender.id && sender.id !== chrome.runtime.id) return
  reply(true)
  void (async () => {
    const tab = await chrome.tabs.getCurrent().catch(() => null)
    if (tab?.id) return
    await begin(message)
  })()
})

void chrome.runtime.sendMessage({ type: 'chatgpt-email-setup-runner-ready' }).catch(() => {})
void chrome.tabs.getCurrent().then(tab => {
  if (tab?.id) return chrome.tabs.remove(tab.id)
}).catch(() => {})
