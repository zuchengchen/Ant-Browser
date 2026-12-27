import { useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { actionOf, kinds, timeOf, titleOf, useQuery } from './control'
import type { Conflict, Item, Kind, Operations, Snapshot } from './control'
import { Compare, Confirm, fieldName, flatten } from './Compare'

const restorable = new Set(['record', 'record_draft', 'grp', 'field_def', 'meta'])
const recordKeys = new Set(['prefix', 'group_id', 'username', 'password', 'totp_secret', 'deleted_at', 'logged_in', 'refunded', 'login_status'])

export function QueryState({ error }: {error?: string}) {
  return error
    ? <p role="alert" className="ks-notice ks-danger">{error}</p>
    : <p role="status" className="ks-muted ks-notice">正在读取…</p>
}

export function Items({ items, empty, open }: {items: Item[]; empty: string; open?: (item: Item) => void}) {
  if (!items?.length) return <p className="ks-empty">{empty}</p>
  return <div className="ks-scroll">
    <table>
      <thead><tr><th>时间</th><th>对象</th><th>操作</th><th>操作人</th><th>设备</th>{open && <th>详情</th>}</tr></thead>
      <tbody>{items.map(item => <tr key={item.id}>
        <td className="ks-date">{timeOf(item.at)}</td>
        <td>{titleOf(item)}</td>
        <td>{actionOf(item)}</td>
        <td>{item.user || '—'}</td>
        <td className="ks-device">{item.device || '—'}</td>
        {open && <td><button type="button" onClick={() => open(item)}>比较</button></td>}
      </tr>)}</tbody>
    </table>
  </div>
}

function Restore({ snapshot, ops, back }: {snapshot: Snapshot; ops: Operations; back: () => void}) {
  const [side, setSide] = useState<'before'|'after'>(snapshot.before ? 'before' : 'after')
  const [field, setField] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [purge, setPurge] = useState(false)
  const draft = snapshot.kind === 'record_draft'
  const legacy = snapshot.action === 'legacy_login'
  const tombstone = draft && (snapshot.after?.deleted === 1 || snapshot.after?.deleted === true)
  const clear = async () => {
    setPurge(false)
    if (tombstone && !ops.busy && !ops.reviewing && await ops.run('purgeDraft',
      {id: snapshot.id, entity: snapshot.entity}, '已清理此草稿的历史。')) back()
  }
  const target = snapshot[side]
  const fields = Object.keys(flatten(target)).filter(key => recordKeys.has(key) || key.startsWith('fields.'))
  const label = draft ? '恢复为新草稿' : '恢复所选内容'
  const disabled = ops.busy || ops.reviewing || !target || (draft && Boolean(target.deleted))
  const apply = async () => {
    setConfirm(false)
    if (!disabled && await ops.run('restore', {id: snapshot.id, field, side},
      draft ? '已恢复到草稿箱。' : '已恢复所选内容并保留历史版本。')) back()
  }
  return <>
    <div className="ks-strip">
      <div><strong>{titleOf(snapshot)}</strong> <span className="ks-muted">{actionOf(snapshot)} · {timeOf(snapshot.at)}</span></div>
      <span className="ks-muted">{snapshot.user} {snapshot.device}</span>
    </div>
    {!legacy && restorable.has(snapshot.kind) && <div className="ks-strip">
      <label>恢复版本
        <select value={side} onChange={e => { setSide(e.target.value === 'before' ? 'before' : 'after'); setField('') }}>
          <option value="before" disabled={!snapshot.before}>修改前</option>
          <option value="after" disabled={!snapshot.after}>修改后</option>
        </select>
      </label>
      {snapshot.kind === 'record' && <label>恢复范围
        <select value={field} onChange={e => setField(e.target.value)}>
          <option value="">整条记录</option>
          {fields.map(key => <option key={key} value={key}>{fieldName(key)}</option>)}
        </select>
      </label>}
      <button type="button" className="ks-primary" disabled={disabled} onClick={() => setConfirm(true)}>{label}</button>
      <span className="ks-muted">蓝色行表示有变动的字段。</span>
    </div>}
    <Compare columns={legacy
      ? [['原账号库', snapshot.before], ['旧版待传值', snapshot.cached], ['处理结果', snapshot.after]]
      : [['修改前', snapshot.before], ['修改后', snapshot.after]]} />
    {tombstone && <div className="ks-strip">
      <button className="ks-danger" type="button" disabled={ops.busy || ops.reviewing} onClick={() => setPurge(true)}>
        永久清理此草稿的历史
      </button>
      <span className="ks-muted">仅限本人已结束、完成同步且没有冲突的草稿。</span>
    </div>}
    {purge && <Confirm title="永久清理草稿历史" label="确认永久清理" phrase="永久清理"
      text={'草稿 #' + snapshot.entity + ' 的历史内容将无法再用于恢复。正式记录和审计记录会保留。'}
      cancel={() => setPurge(false)} confirm={clear} />}
    {confirm && <Confirm title={label} label="确认恢复" cancel={() => setConfirm(false)} confirm={apply}
      text={titleOf(snapshot) + ' 将恢复' + (side === 'before' ? '修改前' : '修改后') + '的' +
        (field ? fieldName(field) : '全部内容') + (draft ? '，并创建一份新草稿。' : '。本次恢复会生成新版本，原历史仍会保留。')} />}
  </>
}

function ViewSnapshot({ id, ops, back }: {id: string; ops: Operations; back: () => void}) {
  const {data, error} = useQuery('snapshot', {id})
  return <>
    <div className="ks-strip"><button type="button" onClick={back} disabled={ops.busy}><ArrowLeft size={15}/>返回历史</button></div>
    {data ? <Restore snapshot={data} ops={ops} back={back} /> : <QueryState error={error} />}
  </>
}

export function History({ ops, kind = '', entity = '' }: {ops: Operations; kind?: Kind | ''; entity?: string}) {
  const [query, setQuery] = useState({kind, entity, offset: 0, limit: 30})
  const [detail, setDetail] = useState('')
  const { data, error } = useQuery('history', query, ops.revision)
  const page = (direction: number) => setQuery({...query, offset: query.offset + direction * query.limit})
  if (detail) return <ViewSnapshot ops={ops} id={detail} back={() => setDetail('')} />
  return <>
    <div className="ks-strip">
      <select aria-label="历史类型" value={query.kind} onChange={e => {
        const key = e.target.value as Kind | ''
        setQuery({kind: key, entity: '', limit: query.limit, offset: 0})
      }}>
        <option value="">所有修改</option>
        {Object.entries(kinds).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
      {query.entity && <button type="button" onClick={() => setQuery({...query, entity: '', offset: 0})}>
        #{query.entity} ×
      </button>}
      {data && <>
        <span className="ks-grow ks-muted">共 {data.total} 条</span>
        <button type="button" disabled={!query.offset} onClick={() => page(-1)}>上一页</button>
        <span>{Math.floor(query.offset/query.limit)+1} / {Math.max(1,Math.ceil(data.total/query.limit))}</span>
        <button type="button" disabled={query.offset+query.limit >= data.total} onClick={() => page(1)}>下一页</button>
      </>}
    </div>
    {data ? <Items items={data.items} empty="没有符合条件的历史版本。" open={item => setDetail(item.id)}/> : <QueryState error={error} />}
  </>
}

function ConflictEditor({ item, ops, back }: {item: Conflict; ops: Operations; back: () => void}) {
  const [choices, setChoices] = useState<Record<string, 'local'|'remote'>>({})
  const [confirm, setConfirm] = useState(false)
  const fields = item.fields ?? []
  const picked = fields.filter(key => choices[key]).length
  const full = fields.length === 1 && fields[0] === '$'
  const legacy = item.source === 'legacyLogin'
  const websiteOnly = item.requiresWebsiteVersion === true
  const local = legacy ? '旧版待传值' : '本地'
  const remote = legacy ? '当前账号库' : '网站'
  const saveLabel = websiteOnly ? '保留网站记录' : '保存处理结果'
  const disabled = ops.busy || ops.reviewing || fields.length === 0 || (!websiteOnly && fields.length !== picked)
  const choose = (key: string) => <div className="ks-choices">
    {(['local','remote'] as const).map(side =>
      <label key={side}><input type="radio" name={key} checked={choices[key] === side}
        onChange={() => setChoices({...choices, [key]: side})} />
        {side === 'local' ? local : remote}
      </label>
    )}
  </div>
  const apply = async () => {
    setConfirm(false)
    if (disabled) return
    const resolution = websiteOnly ? Object.fromEntries(fields.map(key => [key, 'remote'] as const)) : choices
    const message = websiteOnly ? '处理结果已保存。同步完成后，请重新登录以更新验证结果。' : '处理结果已保存，可在修改历史中查看。'
    if (await ops.run('resolve', { id: item.id, choices: resolution }, message)) back()
  }
  return <>
    <div className="ks-strip">
      <button type="button" onClick={back} disabled={ops.busy}><ArrowLeft size={15}/>返回冲突列表</button>
      <strong>{titleOf(item)}</strong>
      <span className="ks-grow ks-muted">{item.reason || '请核对两端修改并选择保留的内容。'}</span>
    </div>
    <div className="ks-strip">
      {!websiteOnly && (full ? <><span>保留整条</span>{choose('$')}</> : <span>已选择 {picked} / {fields.length} 个冲突字段</span>)}
      <button type="button" className="ks-primary" onClick={() => setConfirm(true)} disabled={disabled}>{saveLabel}</button>
    </div>
    <Compare columns={legacy ? [[local, item.local], [remote, item.remote]]
      : [['共同版本', item.base], [local, item.local], [remote, item.remote]]}
      fields={full ? undefined : fields} control={full || websiteOnly ? undefined : choose} />
    {confirm && <Confirm title={websiteOnly ? saveLabel : '保存冲突处理结果'}
      label={websiteOnly ? '确认保留' : '确认保存'} cancel={() => setConfirm(false)} confirm={apply}
      text={websiteOnly ? '将保留网站记录，处理结果可在修改历史中查看。同步完成后，请重新登录以更新验证结果。'
        : '将按所选版本保存' + titleOf(item) + '，保留双方原有内容及处理历史。'} />}
  </>
}

export function Conflicts({ ops }: {ops: Operations}) {
  const {data, error} = useQuery('conflicts', {}, ops.revision)
  const [active, setActive] = useState<Conflict>()
  if (active) return <ConflictEditor item={active} ops={ops} back={() => setActive(undefined)} />
  if (!data) return <QueryState error={error} />
  if (!data.items?.length) return <p className="ks-empty">没有待处理的冲突。</p>
  return <div className="ks-scroll"><table>
    <thead><tr><th>发现时间</th><th>对象</th><th>冲突原因</th><th>处理</th></tr></thead>
    <tbody>{data.items.map(item => <tr key={item.id}>
      <td className="ks-date">{timeOf(item.at)}</td>
      <td>{titleOf(item)}</td>
      <td>{item.reason || (item.fields ?? []).map(fieldName).join('、')}</td>
      <td><button type="button" onClick={() => setActive(item)}>核对版本</button></td>
    </tr>)}</tbody>
  </table></div>
}
