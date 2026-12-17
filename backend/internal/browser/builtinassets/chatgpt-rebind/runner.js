import { runChatGPTRebind, steps } from './run.js'
import { readChatGPTRebind, sameEmailAddress, withRebindTask } from './stage.js'

const startType = 'chatgpt-rebind-start'
let running = false

async function publish(mailbox, current) {
  await chrome.runtime.sendMessage({
    type: 'chatgpt-rebind-status', outlookEmail: mailbox.outlookEmail, status: current, steps,
  }).catch(() => {})
}

async function begin({ email, windowId }) {
  if (running || !email || !Number.isInteger(windowId)) return false
  running = true
  try {
    return await withRebindTask(async () => {
      const mailbox = await readChatGPTRebind()
      if (!mailbox || !sameEmailAddress(email, mailbox.outlookEmail)) return false
      let lastError
      let lastStatus = { step: 'account', message: '正在开始换绑。' }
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
      return true
    })
  } finally {
    running = false
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== startType) return
  if (sender.id && sender.id !== chrome.runtime.id) return
  reply(true)
  void begin(message)
})
