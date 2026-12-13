import { useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Compare, Confirm } from './Compare'
import { QueryState } from './Changes'
import { timeOf, titleOf, useQuery } from './control'
import type { Actions, Operations, Recovery } from './control'

function Preview({ data, ops }: {data: Actions['recovery'][1]; ops: Operations}) {
  const [selected, setSelected] = useState(new Set<string>())
  const [confirm, setConfirm] = useState(false)
  const [active, setActive] = useState<Recovery>()
  const items = data.items ?? []
  const eligible = items.filter(row => row.local)
  const ids = eligible.filter(row => selected.has(row.id)).map(row => row.id)
  const remaining = items.length - ids.length
  const label = ids.length ? '备份并补回 ' + ids.length + ' 项' : '备份并采用网站结果'
  const disabled = !data.token || ops.busy
  const choose = (row: Recovery) => <label>
    <input type="checkbox" aria-label={'补回 ' + titleOf(row)} disabled={!row.local} checked={selected.has(row.id)}
      onChange={e => {
        const next = new Set(selected)
        if (e.target.checked) next.add(row.id)
        else next.delete(row.id)
        setSelected(next)
      }}/>
    补回
  </label>
  const apply = async () => {
    setConfirm(false)
    if (!disabled) await ops.run('recover', {token: data.token, ids}, '已提交恢复选择，正在核对两端数据。')
  }
  if (active) return <>
    <div className="ks-strip">
      <button type="button" onClick={() => setActive(undefined)}><ArrowLeft size={15}/>返回恢复预览</button>
      <strong className="ks-grow">{titleOf(active)}</strong>
      {choose(active)}
    </div>
    <Compare columns={[['本地', active.local], ['网站', active.remote]]} />
  </>
  return <>
    <div className="ks-notice">
      <h3>核对恢复范围</h3>
      <p>勾选需要从本地补回网站的内容。未勾选项以网站为准，待上传或有冲突的修改将保留并单独处理。</p>
      <p>确认后会先创建备份，再恢复所选内容。退出预览不会写回网站，同步保持暂停。</p>
    </div>
    <div className="ks-strip">
      <label><input type="checkbox" checked={ids.length > 0 && ids.length === eligible.length} disabled={!eligible.length}
        onChange={e => setSelected(new Set(e.target.checked ? eligible.map(row => row.id) : []))}/>全部补回</label>
      <span className="ks-muted ks-grow">已选择 {ids.length} / {items.length} 项</span>
      <button type="button" className="ks-primary" onClick={() => setConfirm(true)} disabled={disabled}>{label}</button>
    </div>
    {items.length > 0 ? <div className="ks-scroll"><table>
      <thead><tr><th>补回网站</th><th>对象</th><th>差异</th><th>时间</th><th>详情</th></tr></thead>
      <tbody>{items.map(item => <tr key={item.id}>
        <td>{choose(item)}</td><td>{titleOf(item)}</td>
        <td>{!item.local ? '仅网站存在' : !item.remote ? '仅本地存在' : '内容不同'}</td>
        <td className="ks-date">{timeOf(item.at)}</td>
        <td><button type="button" onClick={() => setActive(item)}>比较</button></td>
      </tr>)}</tbody>
    </table></div> : <p className="ks-empty">未发现内容差异，确认后重新建立同步位置。</p>}
    {confirm && <Confirm title="确认恢复范围" label={label} confirm={apply} cancel={() => setConfirm(false)}
      text={'从本地补回 ' + ids.length + ' 项，' + remaining + ' 项采用网站结果。将先备份，保留待处理修改和历史。'} />}
  </>
}

export function RecoveryPreview({ ops }: {ops: Operations}) {
  const {data, error} = useQuery('recovery', {}, ops.revision)
  if (!data) return <QueryState error={error} />
  if (!data.token) return <QueryState error="无法核实恢复预览，请刷新后重试。" />
  return <Preview key={data.token} data={data} ops={ops} />
}
