const form = document.getElementById('settings')
const controls = document.getElementById('controls')
const email = document.getElementById('email')
const autoNext = document.getElementById('auto-next')
const copy = document.getElementById('copy')
const status = document.getElementById('status')

email.value = outlookRecoveryEmail
autoNext.addEventListener('change', () => { status.textContent = '' })

form.addEventListener('submit', async event => {
  event.preventDefault()
  controls.disabled = true
  try {
    await chrome.storage.local.set({ recoveryEmail: outlookRecoveryEmail, autoClickRecoveryNext: autoNext.checked })
    status.textContent = '已保存到此实例。'
  } catch {
    status.textContent = '保存失败，请重试。'
  } finally {
    controls.disabled = false
  }
})

copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(outlookRecoveryEmail)
    status.textContent = '已复制备用邮箱。'
  } catch {
    email.focus()
    email.select()
    status.textContent = '请复制已选中的邮箱地址。'
  }
})

try {
  const [settings, session] = await Promise.all([
    chrome.storage.local.get(outlookRecoverySettingKeys),
    chrome.storage.session.get('outlookRecoveryNextEmail'),
  ])
  autoNext.checked = shouldAutoClickRecoveryNext(settings, session.outlookRecoveryNextEmail)
  controls.disabled = false
} catch {
  status.textContent = '无法读取此实例的自动点击设置，请刷新重试。'
}
