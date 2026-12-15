import { Loader2, Upload } from 'lucide-react'
import { create } from 'zustand'
import { Button, toast } from '../../../shared/components'
import { errorMessage } from '../../../utils/errors'
import { cancelMofaImport, importMofaAccount, showMofaImportAuthorization, type MofaImportPhase, type MofaImportResult } from '../api/mofa'
import type { BrowserProfile } from '../types'

interface PendingImport {
  phase: MofaImportPhase
  cancel?: Promise<void>
  authorization?: Promise<void>
}

const useMofaImports = create<{ pending: Map<string, PendingImport> }>(() => ({ pending: new Map() }))

const progressLabels: Record<MofaImportPhase, string> = {
  checking: '正在核对账号',
  waiting_for_oauth: '等待 OpenAI 授权，请按授权页提示操作',
  retrying_oauth: '正在重试 OpenAI 授权',
  logging_in: '正在授权页登录本实例的 ChatGPT 账号',
  email_entered: '授权页已显示本实例邮箱。请核对邮箱后点击 Continue（继续）。',
  login_required: '请在授权页继续登录。已同步密码时，可在密码页点击「登录 GPT」',
  verification_required: '请在授权页完成 OpenAI 安全验证',
  saving: '正在保存到 MOFA',
  opening_billing: '正在打开 OpenAI 平台账单页，已登录则直接进入，否则用密码和验证码登录',
  billing_ready: '已打开 OpenAI 平台账单页',
}

function canShowAuthorization(phase: MofaImportPhase) {
  return ['waiting_for_oauth', 'retrying_oauth', 'logging_in', 'email_entered', 'login_required', 'verification_required', 'opening_billing'].includes(phase)
}

function showImportResult(profileName: string, { status, accountId, schedulable, schedulingNotice, schedulingConfirmed, billing }: MofaImportResult) {
  const group = '「GPT-不降智」'
  const outcomes = {
    skipped: ['已跳过', `MOFA 账号 #${accountId} 已在${group}，授权有效。`],
    imported: ['已导入到 MOFA', `已创建账号 #${accountId} 并加入${group}。`],
    reauthorized: ['已重新授权', `已更新账号 #${accountId} 的 OpenAI 授权，账号位于${group}。`],
    group_added: ['已加入分组', `已将账号 #${accountId} 加入${group}。`],
  }
  const [title, message] = outcomes[status]
  const scheduling = schedulable === false ? '该账号的 MOFA 调度当前已关闭。' : schedulable === true ? '该账号的 MOFA 调度已打开。' : '该账号的 MOFA 调度未知。'
  const billingNote = billing === 'opened' ? '已打开 OpenAI 平台账单页。' : billing === 'login_required' ? '请在打开的 OpenAI 账单页继续登录。' : ''
  const show = schedulingConfirmed && schedulable !== null ? toast.success : toast.info
  show(message + scheduling + schedulingNotice + billingNote, undefined, { title: `「${profileName}」${title}` })
}

function setPendingImport(profileId: string, job?: PendingImport) {
  useMofaImports.setState(({ pending }) => {
    const next = new Map(pending)
    if (job) next.set(profileId, job)
    else next.delete(profileId)
    return { pending: next }
  })
}

async function startImport(profile: BrowserProfile) {
  const { profileId, profileName } = profile
  if (!profile.running || useMofaImports.getState().pending.has(profileId)) return
  setPendingImport(profileId, { phase: 'checking' })
  try {
    const result = await importMofaAccount(profileId, phase => {
      const job = useMofaImports.getState().pending.get(profileId)
      if (job && job.phase !== phase) setPendingImport(profileId, { ...job, phase })
    })
    showImportResult(profileName, result)
  } catch (error) {
    const message = errorMessage(error, '导入到 MOFA 失败，请重试。')
    if (message === '已取消 MOFA 导入') {
      toast.info(message, undefined, { title: `「${profileName}」` })
    } else {
      toast.error(message, undefined, {
        title: `「${profileName}」的 MOFA 导入失败`,
        action: message.includes('系统设置') ? { type: 'navigate', label: '打开系统设置', path: '/settings' } : undefined,
      })
    }
  } finally {
    // Keep this profile busy until a cancellation request for this import has returned.
    const cancellation = useMofaImports.getState().pending.get(profileId)?.cancel
    if (cancellation) await cancellation
    setPendingImport(profileId)
  }
}

function requestCancel(profileId: string) {
  const job = useMofaImports.getState().pending.get(profileId)
  if (!job || job.cancel) return
  const cancel = cancelMofaImport(profileId).catch(error => {
    const current = useMofaImports.getState().pending.get(profileId)
    if (current) setPendingImport(profileId, { ...current, cancel: undefined })
    toast.error(errorMessage(error, '发送 MOFA 导入取消请求失败，请重试。'))
  })
  setPendingImport(profileId, { ...job, cancel })
}

function requestShowAuthorization(profileId: string) {
  const job = useMofaImports.getState().pending.get(profileId)
  if (!job || job.cancel || job.authorization || !canShowAuthorization(job.phase)) return

  const authorization = showMofaImportAuthorization(profileId).catch(error => {
    const current = useMofaImports.getState().pending.get(profileId)
    if (current?.authorization === authorization && !current.cancel && canShowAuthorization(current.phase)) {
      toast.error(errorMessage(error, '切换失败，请在该实例中手动切到 OpenAI 授权页。'))
    }
  }).finally(() => {
    const current = useMofaImports.getState().pending.get(profileId)
    if (current?.authorization === authorization) {
      setPendingImport(profileId, { ...current, authorization: undefined })
    }
  })
  setPendingImport(profileId, { ...job, authorization })
}

export function MofaImportAction({ profile, disabled }: { profile: BrowserProfile; disabled: boolean }) {
  const job = useMofaImports(state => state.pending.get(profile.profileId))
  if (job) {
    return (
      <div className="inline-flex min-h-7 max-w-full flex-wrap items-center gap-1.5 whitespace-normal">
        <div className="flex min-w-0 items-center gap-1.5">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--color-text-muted)]" aria-hidden="true" />
          <span className="text-xs text-[var(--color-text-secondary)]" role="status">{job.cancel ? '取消中' : progressLabels[job.phase]}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {canShowAuthorization(job.phase) && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => requestShowAuthorization(profile.profileId)}
              disabled={!!job.cancel}
              loading={!!job.authorization}
              aria-label={`切到授权页，实例「${profile.profileName}」`}
            >
              切到授权页
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={() => requestCancel(profile.profileId)} disabled={!!job.cancel} aria-label={`取消「${profile.profileName}」的 MOFA 导入`}>
            取消
          </Button>
        </div>
      </div>
    )
  }
  if (!profile.running) return null
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={() => { void startImport(profile) }}
      disabled={disabled || !profile.debugReady}
      title={profile.debugReady ? undefined : '请等待实例就绪后导入'}
      aria-label={`导入到 MOFA，实例「${profile.profileName}」`}
    >
      <Upload className="h-3.5 w-3.5" aria-hidden="true" />导入到 MOFA
    </Button>
  )
}
