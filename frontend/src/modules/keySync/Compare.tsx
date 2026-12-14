import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import type { Row } from './control'

const names: Record<string, string> = {
  id: '编号', record_id: '关联记录', version: '版本', revision: '修订号', user_id: '用户编号',
  prefix: '前缀', username: '用户名', password: '密码', totp_secret: '2FA 密钥', group_id: '分组编号',
  source_line: '邮箱原文', email: '邮箱地址', import_text: '导入原文', form: '草稿内容',
  pending_import_notes: '待追加备注', used_at: '领用时间', updated_at: '修改时间', created_at: '创建时间',
  created_by: '创建人', updated_by: '修改人', base_version: '原记录版本', record_version: '关联版本',
  deleted: '已删除', deleted_at: '删除时间', name: '名称', type: '类型', role: '用途',
  options: '选项', sort: '排序', hidden: '已隐藏', archived: '已归档', logged_in: '已登录',
  refunded: '已退款', login_status: '能否登录', schedulable: '调度', key: '项目', value: '内容',
  body: '处理详情', fields: '自定义字段', '$': '整条内容',
}

export function fieldName(key: string) {
  if (key.startsWith('fields.')) return '自定义字段 #' + key.slice(7)
  if (key.startsWith('form.')) return '草稿 · ' + (names[key.slice(5)] || key.slice(5))
  if (key.startsWith('value.')) return '业务设置 · ' + key.slice(6)
  return names[key] || key
}

const jsonColumns = new Set(['fields', 'form', 'value', 'body', 'options', 'pending_import_notes'])
const publicColumns = new Set([
  'id', 'group_id', 'record_id', 'user_id', 'version', 'revision', 'base_version', 'created_by', 'updated_by',
  'created_at', 'updated_at', 'deleted_at', 'deleted', 'archived', 'hidden', 'used_at', 'logged_in',
  'refunded', 'login_status', 'schedulable', 'sort', 'type', 'name', 'role', 'prefix', 'username', 'email',
])

function parseColumn(key: string, val: unknown) {
  if (!jsonColumns.has(key) || typeof val !== 'string') return val
  try { return JSON.parse(val) as unknown }
  catch { return val }
}

function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type Version = Row | null | undefined

// Keep the server's field paths as identifiers, regardless of their display names.
export function flatten(row: Version): Row {
  const result: Row = Object.create(null)
  for (const [key, raw] of Object.entries(row ?? {})) {
    const value = parseColumn(key, raw)
    if (['fields', 'form', 'value'].includes(key) && isRow(value)) {
      for (const [id, v] of Object.entries(value)) {
        const path = key + '.' + id
        if ((path === 'form.fields' || path === 'value.field_roles') && isRow(v)) {
          for (const [sub, field] of Object.entries(v)) result[path + '.' + sub] = field
        } else result[path] = v
      }
    } else {
      result[key] = value
    }
  }
  return result
}

function format(field: string, value: unknown) {
  if (field === 'schedulable') {
    if (value === null) return '未知'
    if (value === true || value === 1) return '开启'
    if (value === false || value === 0) return '关闭'
  }
  if (value === null) return '空值'
  if (value === undefined) return '无此字段'
  if (value === '') return '空字符串'
  if (typeof value === 'boolean') return value ? '是' : '否'
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)
}

function Cell({ field, value }: {field: string; value: unknown}) {
  const [revealed, setRevealed] = useState(false)
  useEffect(() => {
    if (!revealed) return
    const hide = () => setRevealed(false)
    window.addEventListener('blur', hide)
    const timer = window.setTimeout(hide, 15000)
    return () => { window.clearTimeout(timer); window.removeEventListener('blur', hide) }
  }, [revealed])
  const secret = !publicColumns.has(field) && value != null && value !== ''
  return <span className="ks-cell">
    <span className="ks-text">{secret && !revealed ? '••••••' : format(field, value)}</span>
    {secret && <button className="ks-icon" type="button" aria-label={(revealed ? '隐藏' : '显示') + fieldName(field)}
      aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>
      {revealed ? <EyeOff size={15} /> : <Eye size={15} />}
    </button>}
  </span>
}

export function Compare({ columns, fields, control }: {
  columns: [string, Version][]
  fields?: string[]
  control?: (field: string) => ReactNode
}) {
  const flat = columns.map(([, row]) => flatten(row))
  const all = [...new Set(flat.flatMap(row => Object.keys(row)))]
  const shown = fields ?? all
  return <div className="ks-scroll">
    <table className="ks-compare">
      <thead><tr><th>字段</th>{columns.map(([label]) => <th key={label}>{label}</th>)}
        {control && <th>采用版本</th>}</tr></thead>
      <tbody>
        {shown.map(field => {
          const values = flat.map((row, i) => field === '$' ? columns[i][1] : row[field])
          const changed = values.some(value => JSON.stringify(value) !== JSON.stringify(values[0]))
          return <tr key={field} className={changed ? 'ks-changed' : ''}>
            <th scope="row">{fieldName(field)}</th>
            {values.map((value, i) => <td key={columns[i][0]}>
              {columns[i][1] == null ? <span className="ks-muted">无记录</span> : <Cell field={field} value={value} />}
            </td>)}
            {control && <td>{control(field)}</td>}
          </tr>
        })}
      </tbody>
    </table>
  </div>
}

export function Confirm({ title, text, confirm, cancel, label, phrase }: {
  title: string
  text: string
  confirm: () => void
  cancel: () => void
  label: string
  phrase?: string
}) {
  const [typed, setTyped] = useState('')
  const modal = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = modal.current!
    el.showModal()
    return () => el.close()
  }, [])
  return <dialog className="ks-confirm" ref={modal} aria-labelledby="ks-confirm-title" onCancel={cancel}>
    <h3 id="ks-confirm-title">{title}</h3>
    <p>{text}</p>
    {phrase && <label>输入「{phrase}」后可继续
      <input type="text" autoComplete="off" autoFocus value={typed} onChange={e => setTyped(e.target.value)} />
    </label>}
    <footer className="ks-flex">
      <button type="button" onClick={cancel}>取消</button>
      <button type="button" className={phrase ? 'ks-critical' : 'ks-primary'} disabled={!!phrase && typed !== phrase}
        onClick={confirm}>{label}</button>
    </footer>
  </dialog>
}
