const form = document.getElementById('settings')
const controls = document.getElementById('controls')
const email = document.getElementById('email')
const copy = document.getElementById('copy')
const status = document.getElementById('status')

function updateCopyButton() {
  copy.disabled = !email.value || !email.validity.valid
}

email.addEventListener('input', () => {
  updateCopyButton()
  status.textContent = ''
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  const address = email.value.trim()
  controls.disabled = true
  try {
    if (address) {
      await chrome.storage.local.set({ recoveryEmail: address })
      status.textContent = '备用邮箱已保存到此实例。'
    } else {
      await chrome.storage.local.remove('recoveryEmail')
      status.textContent = '已清除备用邮箱。'
    }
  } catch {
    status.textContent = '保存失败，请重试。'
  } finally {
    controls.disabled = false
  }
})

copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(email.value)
    status.textContent = '已复制备用邮箱。'
  } catch {
    email.focus()
    email.select()
    status.textContent = '请复制已选中的邮箱地址。'
  }
})

try {
  const { recoveryEmail } = await chrome.storage.local.get('recoveryEmail')
  email.value = typeof recoveryEmail === 'string' ? recoveryEmail : ''
  controls.disabled = false
  updateCopyButton()
} catch {
  status.textContent = '无法读取此实例的备用邮箱，请刷新重试。'
}
