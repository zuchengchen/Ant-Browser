import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { desktop, listen, type DesktopStatus } from '../../modules/keypouch/desktop'
import { waitForAppReady } from '../../utils/appReady'

const labels = {
  syncing: '后台同步中', paused: '已暂停', offline: '离线，自动重试',
  auth: '需要验证', locked: '已锁定', error: '同步失败',
  recovery: '待确认恢复', conflicts: '待处理冲突', scheduling: 'MOFA 读数待同步', done: '已同步',
}
type Hint = { kind: keyof typeof labels; saved?: number }

function hintFor(s: DesktopStatus): Hint | undefined {
  if (s.state === 'signed_out' || (s.state === 'offline' && !s.error && !s.pending)) return
  const saved = s.initializing ? s.imported : undefined
  if (s.state !== 'online' && s.state !== 'syncing') return { kind: s.state, saved }
  // Empty incremental checks run repeatedly, even when there is no work.
  if (s.initializing || s.downloads || s.pending > s.conflicts) return { kind: 'syncing', saved }
  if (s.conflicts) return { kind: 'conflicts' }
  if (s.scheduling) return { kind: 'scheduling' }
}

export function KeySyncIndicator({ label, collapsed }: { label: string; collapsed: boolean }) {
  const [hint, setHint] = useState<Hint>()
  useEffect(() => {
    let active = true
    let generation = 0
    let current: Hint | undefined
    let timer: number | undefined
    const receive = (status: DesktopStatus) => {
      if (!active || !status) return
      generation++
      // Retain an error while its automatic retry is in flight.
      if (status.state === 'syncing' && status.error && (current?.kind === 'offline' || current?.kind === 'error')) return
      let next = hintFor(status)
      if (!next && status.state === 'online' && current?.kind === 'done') return
      if (!next && status.state === 'online' && current?.kind === 'syncing') next = { kind: 'done' }
      if (current?.kind === next?.kind && current?.saved === next?.saved) return
      window.clearTimeout(timer)
      current = next
      setHint(next)
      if (next?.kind === 'done') {
        timer = window.setTimeout(() => {
          current = undefined
          setHint(undefined)
        }, 2500)
      }
    }
    const off = listen<DesktopStatus>('key:status', receive)
    // A new signed-out, locked or paused site won't send progress events.
    // Its snapshot must not overwrite an event received while waiting.
    const refresh = () => {
      const serial = ++generation
      void waitForAppReady().then(async () => {
        if (!active || serial !== generation) return
        const initial = await desktop().KeyDesktopStatus()
        if (serial === generation) receive(initial)
      }).catch(() => { /* A later status event can still populate the indicator. */ })
    }
    refresh()
    window.addEventListener('key:site-saved', refresh)
    return () => {
      active = false
      off?.()
      window.removeEventListener('key:site-saved', refresh)
      window.clearTimeout(timer)
    }
  }, [])

  const state = hint && labels[hint.kind]
  const saved = hint?.saved == null ? '' : `已保存 ${hint.saved.toLocaleString('zh-CN')} 条`
  const description = [state, saved].filter(Boolean).join('，')
  return (
    <span className={collapsed ? 'absolute inset-0' : 'flex min-w-0 flex-1 items-center justify-between gap-1'}
      title={description ? `${label} · ${description}` : undefined}>
      {!collapsed && <span className="shrink-0 text-sm font-medium">{label}</span>}
      <span id="key-sync-hint" className="min-w-0">
        {hint && (
          <span data-testid="key-global-sync" data-state={hint.kind}
            className={clsx('flex flex-col items-end text-xs leading-4 text-[var(--color-text-secondary)]',
              collapsed && 'absolute right-1.5 top-1.5')}>
            <span className="flex items-center gap-1">
              <span className={clsx('size-2 shrink-0 rounded-full',
                hint.kind === 'syncing' ? 'bg-[var(--color-info)]'
                  : hint.kind === 'done' ? 'bg-[var(--color-success)]'
                  : hint.kind === 'error' || hint.kind === 'auth' ? 'bg-[var(--color-error)]'
                  : 'bg-[var(--color-warning)]')} />
              <span className={collapsed ? 'sr-only' : 'whitespace-nowrap'}>{state}</span>
            </span>
            {saved && <span className={collapsed ? 'sr-only' : 'max-w-full truncate text-[11px] tabular-nums'}>{saved}</span>}
          </span>
        )}
      </span>
    </span>
  )
}
