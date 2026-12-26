import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, Lock, Pause, Play, RefreshCw } from 'lucide-react'
import { desktop, listen, syncError, watchActivity } from '../keypouch/desktop'
import type { DesktopStatus } from '../keypouch/desktop'
import { preserveKeyEditor } from '../keypouch/leave'
import { command, errorText, timeOf, useQuery } from './control'
import type { Operations } from './control'
import { Conflicts, History, Items, QueryState } from './Changes'
import { Access, Security } from './Security'
import { RecoveryPreview } from './Recovery'
import './style.css'

const labels: Record<DesktopStatus['state'], string> = {
  signed_out: '未登录', locked: '已锁定', auth: '需要验证', online: '在线',
  offline: '离线', paused: '已暂停', recovery: '等待恢复确认', syncing: '正在同步', error: '同步失败',
}

function useDesktopStatus() {
  const [status, setStatus] = useState<DesktopStatus>()
  const [failure, setFailure] = useState('')
  const generation = useRef(0)
  const receive = useCallback((next: DesktopStatus) => {
    generation.current++
    if (!next || !Object.prototype.hasOwnProperty.call(labels, next.state)) {
      setStatus(undefined)
      setFailure('同步状态无效，请重试。')
      return
    }
    setFailure('')
    setStatus(next)
  }, [])
  const refresh = useCallback(async () => {
    const serial = ++generation.current
    try {
      const next = await desktop().KeyDesktopStatus()
      if (serial === generation.current) receive(next)
    } catch (error) {
      if (serial !== generation.current) return
      setStatus(undefined)
      setFailure(errorText(error))
    }
  }, [receive])
  useEffect(() => {
    const stop = listen<DesktopStatus>('key:status', receive)
    void refresh()
    return () => { generation.current++; stop?.() }
  }, [receive, refresh])
  return { status, failure, refresh }
}

function Queue({ revision }: {revision: number}) {
  const {data, error} = useQuery('queue', {}, revision)
  if (!data) return <QueryState error={error} />
  return <>
    <h3 className="ks-strip">待上传的修改</h3>
    <Items items={data.pending} empty="没有待上传的本地修改。" />
    {!!data.scheduling?.length && <>
      <h3 className="ks-strip">MOFA 读数</h3>
      <table><tbody>{data.scheduling.map(item => <tr key={`${item.kind ?? 'scheduling'}:${item.id}`}><td>账号记录 #{item.id}</td>
        <td>{item.kind === 'observation' ? {
          pending: '本机已更新，等待同步到 Key',
          retry: 'Key 暂未接收，等待重试',
          unavailable: '请升级 Key 并配置接收读数的 MOFA 站点',
          conflict: '记录版本已变化，请重新更新信息',
          source_mismatch: 'Ant 和 Key 的 MOFA 站点不一致',
        }[item.state] : {
          pending: '本机已保存，网站待核实',
          retry: '网站暂未确认，等待重试',
          unavailable: '网站暂不支持调度核实',
          conflict: '账号或调度状态已变化，请核对后重新读取',
          source_mismatch: 'Ant 和 Key 的 MOFA 站点不一致',
        }[item.state]}</td></tr>)}</tbody></table>
    </>}
    <h3 className="ks-strip">同步日志</h3>
    {data.logs?.length
      ? <table><tbody>{data.logs.map((event, index) =>
        <tr key={index}><td className="ks-date">{timeOf(event.at)}</td><td>{event.message}</td></tr>
      )}</tbody></table>
      : <p className="ks-empty">暂无同步日志。</p>}
  </>
}

const sections = {
  queue: '同步进度', conflicts: '冲突处理', history: '修改历史', security: '本地安全', recovery: '恢复预览',
}
type Section = keyof typeof sections

function Center({ status, refresh }: {status: DesktopStatus; refresh: () => Promise<void>}) {
  const query = new URLSearchParams(useLocation().search)
  const record = query.get('record')
  const draft = query.get('draft')
  const kind = record ? 'record' : draft ? 'record_draft' : ''
  const reviewing = status.state === 'recovery'
  const blocked = ['locked', 'auth', 'signed_out'].includes(status.state)
  const paused = status.state === 'paused'
  const issue = syncError(status)
  const [selected, setSection] = useState<Section>(kind ? 'history' : reviewing ? 'recovery' : 'queue')
  const available = (Object.keys(sections) as Section[]).filter(key => {
    if (key === 'recovery') return reviewing
    return !status.initializing || (key !== 'history' && key !== 'conflicts')
  })
  const section = available.includes(selected) ? selected : reviewing ? 'recovery' : 'queue'
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState({message: '', failed: false})
  const [revision, setRevision] = useState(0)
  const [view, setView] = useState(0)
  const [queueVersion, setQueueVersion] = useState(0)
  const executing = useRef(false)
  useEffect(() => {
    if (section === 'queue' || section === 'conflicts') setQueueVersion(prev => prev + 1)
  }, [status.pending, status.conflicts, status.scheduling, status.schedulingNeedsReview, status.downloads, status.last, status.initializing])
  const run: Operations['run'] = async (action, payload, message) => {
    if (executing.current) return false
    executing.current = true
    setBusy(true)
    setFeedback({message: '', failed: false})
    try {
      if (action === 'lock' && !(await preserveKeyEditor())) throw new Error('编辑内容尚未保存，请稍后重试。')
      await command(action, payload)
      setFeedback({message, failed: false})
      setRevision(x => x + 1)
      return true
    } catch (err) {
      setFeedback({message: errorText(err), failed: true})
      return false
    } finally {
      await refresh()
      executing.current = false
      setBusy(false)
    }
  }
  const ops: Operations = {busy, reviewing, revision, run}
  const change = (page: Section) => {
    setFeedback({message: '', failed: false})
    setSection(page)
  }
  return <>
    <header className="ks-header">
      <Link to="/key"><ArrowLeft size={16}/>账号列表</Link>
      <h2>同步中心</h2>
      <span className={'ks-state ks-' + status.state}>{labels[status.state]}</span>
      <span className="ks-muted ks-grow">{status.site} {!blocked && status.username}</span>
      {!blocked && <>
        {!reviewing && <>
          <button type="button" className="ks-primary" disabled={busy || status.state === 'syncing' || paused}
            onClick={() => void run('sync', {}, '已请求同步，请查看最新进度。')}>
            <RefreshCw size={15}/>{status.state === 'error' || status.state === 'offline' ? '重试同步' : '立即同步'}
          </button>
          <button type="button" disabled={busy} onClick={() => void run(paused ? 'resume' : 'pause', {}, paused ? '已恢复同步。' : '已暂停同步。')}>
            {paused ? <><Play size={15}/>恢复同步</> : <><Pause size={15}/>暂停同步</>}
          </button>
        </>}
        {status.passwordSet && <button type="button" disabled={busy} onClick={() => void run('lock', {}, '')}><Lock size={15}/>立即锁定</button>}
      </>}
    </header>
    {issue && <p className="ks-notice ks-danger" role="alert">{issue}</p>}
    {feedback.message && <p className={'ks-notice ' + (feedback.failed ? 'ks-danger' : 'ks-ok')} role={feedback.failed ? 'alert' : 'status'}>
      {feedback.message}
    </p>}
    {blocked ? <Access status={status} ops={ops} /> : <>
      {reviewing && <div className="ks-strip ks-alert">
        <AlertTriangle size={17}/>
        <span className="ks-grow">网站数据库可能已回退。普通同步已暂停，请核对两端差异。</span>
        {section !== 'recovery' && <button type="button" onClick={() => change('recovery')}>核对差异</button>}
      </div>}
      <div className="ks-summary">
        <span>上次同步 <b>{timeOf(status.last)}</b></span>
        <span>待上传 <b>{status.pending}</b></span>
        {status.initializing
          ? <span data-testid="sync-imported">本地数据初始化 · 已同步 <b>{status.imported}</b> 条变更</span>
          : !!status.downloads && <span>本批变更 <b>{status.downloads}</b></span>}
        <span>冲突 <b>{status.conflicts}</b></span>
        {!!status.scheduling && <span>待核实调度 <b>{status.scheduling}</b></span>}
      </div>
      <nav className="ks-tabs" aria-label="同步管理">
        {available.map(key =>
          <button type="button" key={key} disabled={busy} aria-current={section === key ? 'page' : undefined}
            onClick={() => change(key)}>{sections[key]}
            {key === 'conflicts' && status.conflicts > 0 && <b className="ks-danger">{status.conflicts}</b>}
          </button>
        )}
        <span className="ks-grow"/>
        {section !== 'security' && <button type="button" disabled={busy} onClick={() => { setView(v => v + 1); void refresh() }}>
          <RefreshCw size={14}/>刷新
        </button>}
      </nav>
      <div className="ks-panel" key={view}>
        {section === 'queue' && <Queue revision={revision + queueVersion} />}
        {section === 'conflicts' && <Conflicts ops={{...ops,revision: revision + queueVersion}}/>}
        {section === 'history' && <History ops={ops} kind={kind} entity={record || draft || ''}/>}
        {section === 'security' && <Security status={status} ops={ops} />}
        {section === 'recovery' && reviewing && <RecoveryPreview ops={ops} />}
      </div>
    </>}
  </>
}

export function KeySyncPage() {
  useEffect(watchActivity, []);
  const { status, failure, refresh } = useDesktopStatus()
  const search = useLocation().search
  const scope = status && JSON.stringify([
    status.site, status.username, search,
    ['locked','auth','signed_out'].includes(status.state) ? status.state : 'open',
  ])
  return <section className="key-sync" aria-label="Key 同步中心">
    {status ? <Center key={scope} status={status} refresh={refresh}/> : <>
      <QueryState error={failure}/>
      {failure && <button type="button" onClick={refresh}>重试</button>}
    </>}
  </section>
}
