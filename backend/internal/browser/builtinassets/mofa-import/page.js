import { focusMofaAuthorization, requestMofaImport } from './account.js'
import { takeToolbarPermit } from './permit.js'
import { configuredMofa } from './site.js'

const versionLabel = document.getElementById('version')
const siteLabel = document.getElementById('site')
const status = document.getElementById('status')
const showAuthorization = document.getElementById('show-authorization')
const authorizationStatus = document.getElementById('authorization-status')
const pageURL = chrome.runtime.getURL('import.html')

function pluginVersion() {
  return chrome.runtime.getManifest?.()?.version || ''
}

if (versionLabel) versionLabel.textContent = pluginVersion()
const fromToolbar = '请点击浏览器工具栏中的「导入到 MOFA」图标发起导入。'
const permitUnavailable = '无法确认本次 MOFA 导入的启动许可，请重新点击浏览器工具栏中的「导入到 MOFA」。'
const notConfigured = '请先在 Ant 的「系统设置 → 基础设置」配置 MOFA 后台地址、管理员用户名和密码。'
const missingBridge = '无法连接 Ant 的 MOFA 导入服务。请确认 Ant 正在运行，再重开工具栏。'
const outcomes = {
  skipped: '已核对。账号授权有效且已在「GPT-不降智」，本次跳过。',
  imported: '已导入账号，并加入「GPT-不降智」。',
  reauthorized: '已重新授权原账号，并确认账号在「GPT-不降智」。',
  group_added: '已将原账号加入「GPT-不降智」。',
}
const billingNotes = {
  opened: '已打开 OpenAI 平台账单页。',
  login_required: '请在打开的 OpenAI 账单页继续登录。',
}
const phaseLabels = {
  checking: '正在核对本实例登录的 ChatGPT 账号。',
  waiting_for_oauth: '正在等待 OpenAI 授权。如需验证或确认，请在授权页继续。',
  retrying_oauth: '正在重试 OpenAI 授权。',
  logging_in: '正在 OpenAI 授权页登录本实例的 ChatGPT 账号。',
  email_entered: '授权页已显示本实例邮箱。请核对邮箱后点击 Continue（继续）。',
  login_required: '正在用本机同步的 GPT 密码登录同一账号。若仍停在 OpenAI 密码页，可点击工具栏的「登录 GPT」。',
  verification_required: '请在授权页完成 OpenAI 安全验证，导入随后会自动继续。',
  saving: '正在保存到 MOFA。',
  opening_billing: '正在打开 OpenAI 平台账单页。已登录账号会直接点击进入；否则自动填写本机同步的邮箱、密码和验证器动态码。',
  billing_ready: '已打开 OpenAI 平台账单页。',
}

const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')

function showPhase(phase) {
  if (!Object.hasOwn(phaseLabels, phase)) return
  status.textContent = phaseLabels[phase]
  showAuthorization.hidden = !['waiting_for_oauth', 'retrying_oauth', 'logging_in', 'email_entered', 'login_required', 'verification_required', 'opening_billing'].includes(phase)
  authorizationStatus.textContent = ''
}

async function startImport() {
  try {
    const permitted = await takeToolbarPermit()
    if (!permitted) {
      status.textContent = fromToolbar
      return
    }
  } catch {
    status.textContent = permitUnavailable
    return
  }
  status.textContent = '正在启动 MOFA 导入。'
  const clickAction = new AbortController()
  let challenge
  try {
    const config = await configuredMofa().catch(() => null)
    if (!config?.site) throw new Error(notConfigured)
    siteLabel.textContent = config.site
    if (!config.bridgePort) throw new Error(missingBridge)
    const proofBytes = crypto.getRandomValues(new Uint8Array(32))
    const proof = hex(proofBytes)
    const digest = hex(await crypto.subtle.digest('SHA-256', proofBytes))
    const expires = performance.now() + 20_000
    challenge = digest
    // Ant checks the browser and extension identity before consuming the
    // challenge. Only the digest is used to locate this tab.
    Object.defineProperty(window, 'antMofaClaimBridge', {
      value(candidate) {
        if (challenge !== candidate || typeof candidate !== 'string' || performance.now() > expires) return false
        challenge = undefined
        return true
      },
    })
    history.replaceState(null, '', `${pageURL}#ant-mofa-${digest}`)
    showAuthorization.addEventListener('click', async event => {
      if (!event.isTrusted || showAuthorization.hidden || showAuthorization.disabled) return
      showAuthorization.disabled = true
      authorizationStatus.textContent = ''
      try {
        await focusMofaAuthorization(config, proof)
      } catch (error) {
        if (!showAuthorization.hidden) authorizationStatus.textContent = error.message
      } finally {
        showAuthorization.disabled = false
      }
    }, {signal: clickAction.signal})
    status.textContent = phaseLabels.checking
    const result = await requestMofaImport(config, proof, showPhase)
    const scheduling = result.schedulable === false ? '该账号的 MOFA 调度当前已关闭。' : result.schedulable === true
      ? '该账号的 MOFA 调度已打开。' : '该账号的 MOFA 调度未知。'
    const notice = typeof result.schedulingNotice === 'string' ? result.schedulingNotice : '本机账号列表未确认调度状态。'
    const billing = billingNotes[result.billing] || ''
    status.textContent = outcomes[result.status] + scheduling + notice + billing
  } catch (error) {
    status.textContent = error?.message || missingBridge
  } finally {
    clickAction.abort()
    showAuthorization.hidden = true
    authorizationStatus.textContent = ''
    challenge = undefined
    history.replaceState(null, '', pageURL)
  }
}

void startImport()
