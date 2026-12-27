import { useEffect, useState } from 'react'
import { desktop } from '../keypouch/desktop'

export type Kind = 'record'|'grp'|'field_def'|'record_draft'|'meta'|'outlook_mailbox'|'desktop_event'
export type Row = Record<string, unknown>
export interface Item {
  id: string // entry's unique id, independent of entity
  kind: Kind
  entity: string // local record number or draft UUID etc
  label?: string // human-readable, not sensitive
  at: string
  action: string
  user?: string
  device?: string
}
export interface Snapshot extends Item {
  before?: Row | null
  cached?: Row | null
  after?: Row | null
}
export interface Conflict extends Item {
  source?: 'legacyLogin'
  requiresWebsiteVersion?: boolean
  base: Row | null
  local: Row | null
  remote: Row | null
  fields: string[] // e.g. ['username','fields.42'] or ['$'] for whole entity conflicts (delete vs edit/mailbox)
  reason?: string
}
export interface Recovery extends Item {
  local: Row | null
  remote: Row | null
}
export interface Actions {
  sync: [{},{}] // manual sync and retry
  pause: [{},{}]
  resume: [{},{}]
  lock: [{},{}]
  unlock: [{password: string},{}] // local password, may follow successful online auth
  password: [{current: string,next: string,minutes: number},{}] // blank next removes, minutes=0 disables idle lock
  purgeDraft: [{id: string,entity: string},{}]
  queue: [{},{pending: Item[],logs: {at:string,message:string}[],
    scheduling?: {id: number, kind?: 'observation', state: 'pending'|'retry'|'unavailable'|'conflict'|'source_mismatch'}[]}] // redacted
  history: [{kind: Kind|'',entity: string,offset: number,limit: number},{items: Item[],total: number}] // '' unfiltered
  snapshot: [{id: string},Snapshot]
  restore: [{id: string,field: string,side: 'before'|'after'},{}] // field='' whole version, supports fields.x
  conflicts: [{},{items: Conflict[]}]
  resolve: [{id:string,choices:Record<string,'local'|'remote'>},{}]
  recovery: [{},{token: string,items: Recovery[]}]
  recover: [{token:string,ids:string[]},{}] // confirmed selections only. Cancel leaves synchronization suspended, no RPC.
}

export function errorText(error: unknown) {
  return (error instanceof Error ? error.message : typeof error === 'string' ? error : '')
    || '操作失败，请检查本机存储和站点连接。'
}

type Query = 'queue' | 'history' | 'snapshot' | 'conflicts' | 'recovery'
export type Command = Exclude<keyof Actions, Query>

async function request<T extends keyof Actions>(action: T, payload: string): Promise<Actions[T][1]> {
  const body = await desktop().KeyDesktopControl(action, payload)
  try {
    return JSON.parse(body || '{}')
  } catch {
    throw new Error('同步中心未能读取本机响应，请重试。')
  }
}

export function command<T extends Command>(action: T, payload: Actions[T][0]) {
  return request(action, JSON.stringify(payload))
}

// Ignore late replies when navigating out of a record, switching user or locking.
export function useQuery<T extends Query>(action: T, payload: Actions[T][0], revision = 0): { data?: Actions[T][1]; error?: string } {
  const input = JSON.stringify(payload)
  const [result, setResult] = useState<{ input: string; data?: Actions[T][1]; error?: string }>()
  useEffect(() => {
    let current = true
    void request(action, input).then(
      data => { if (current) setResult({ input, data }) },
      error => { if (current) setResult({ input, error: errorText(error) }) },
    )
    return () => { current = false }
  }, [action, input, revision])
  return result?.input === input ? result : {}
}

export const kinds: Record<Kind, string> = {
  record: '账号记录', grp: '分组', field_def: '字段设置', record_draft: '编辑草稿',
  meta: '业务设置', outlook_mailbox: 'OL 邮箱', desktop_event: '设备与处理记录',
}

export function titleOf(item: Item) {
  return (kinds[item.kind] ?? item.kind) + ' · ' + (item.label || '#' + item.entity)
}

export function actionOf(item: Item) {
  const actions: Record<string, string> = {
    insert: '新增', create: '新增', update: '修改', delete: '删除', remove: '删除', restore: '恢复',
    pending: '待上传', conflict: '冲突', resolution: '解决冲突', recovered: '补回历史', binding: '实例关联', purge: '清理草稿',
    resolve: '处理冲突', resolved: '已解决', import: '导入', move: '移动', assign: '领用', upsert: '保存',
    legacy_login: '核对旧版待传凭据',
  }
  return actions[item.action?.toLowerCase()] ?? item.action
}

export function timeOf(value: string) {
  if (!value || value.startsWith('0001-')) return '—'
  const time = new Date(value)
  return Number.isNaN(time.getTime()) ? '—' : time.toLocaleString('zh-CN', { hour12: false })
}

export interface Operations {
  busy: boolean
  reviewing: boolean
  revision: number
  run<T extends Command>(action: T, data: Actions[T][0], message: string): Promise<boolean>
}
