import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { LockKeyhole } from 'lucide-react'
import type { DesktopStatus } from '../keypouch/desktop'
import type { Operations } from './control'
import { Confirm } from './Compare'

export function Access({ status, ops }: {status: DesktopStatus; ops: Operations}) {
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const unlock = async () => {
    if (await ops.run('unlock', {password}, '已解锁。')) navigate('/key')
    else setPassword('')
  }
  if (status.state !== 'locked') return <div className="ks-access">
    <h3>{status.state === 'auth' ? '请重新验证 Key 身份' : '请先登录 Key'}</h3>
    <p>{status.state === 'auth' ? '同步已暂停，本机待传数据会保留。' : '首次登录需要联网。'}</p>
    <Link className="ks-primary" to="/key">前往登录</Link>
  </div>
  return <form className="ks-access" onSubmit={e => { e.preventDefault(); void unlock() }}>
    <h3><LockKeyhole size={18}/>解锁本地数据</h3>
    {status.passwordSet && <label>本地解锁密码
      <input type="password" required autoFocus autoComplete="off" value={password}
        onChange={e => setPassword(e.target.value)} />
    </label>}
    <button className="ks-primary" disabled={ops.busy || (status.passwordSet && !password)}>解锁</button>
  </form>
}

export function Security({ status, ops }: {status: DesktopStatus; ops: Operations}) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [minutes, setMinutes] = useState(String(status.minutes || 0))
  const [remove, setRemove] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const submit = async () => {
    setConfirm(false)
    setError('')
    if (!remove && (!next || next !== again)) {
      setError('两次输入的本地密码必须相同。')
      return
    }
    const result = await ops.run('password', { current, next: remove ? '' : next, minutes: remove ? 0 : Number(minutes) },
      remove ? '已恢复本机自动解锁。' : '已保存本地锁定设置。')
    if (result) {
      setCurrent('')
      setNext('')
      setAgain('')
      setRemove(false)
    }
  }
  return <form className="ks-security" onSubmit={e => {
    e.preventDefault()
    if (remove) setConfirm(true)
    else void submit()
  }}>
    <h3>{status.passwordSet ? '本地密码保护已开启' : '当前由系统用户自动解锁'}</h3>
    <p className="ks-muted">自动解锁时，使用当前系统账号的人也能访问本地 Key 数据。本地密码独立于网站密码，请妥善保管。</p>
    {status.passwordSet && <>
      <label>当前本地密码
        <input type="password" required autoComplete="off" value={current} onChange={e => setCurrent(e.target.value)} />
      </label>
      <label className="ks-inline"><input type="checkbox" checked={remove} onChange={e => setRemove(e.target.checked)} />
        移除本地密码并恢复自动解锁</label>
    </>}
    {!remove && <>
      <label>{status.passwordSet ? '新本地密码' : '设置本地密码'}
        <input type="password" required autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} />
      </label>
      <label>再次输入本地密码
        <input type="password" required autoComplete="new-password" value={again} onChange={e => setAgain(e.target.value)} />
      </label>
      <label>空闲后自动锁定（分钟，0 为关闭）
        <input type="number" min={0} max={1440} step={1} required value={minutes} onChange={e => setMinutes(e.target.value)} />
      </label>
      {status.passwordSet && <p className="ks-muted">仅调整时长时，可在新密码处重复输入当前本地密码。</p>}
    </>}
    {error && <p role="alert" className="ks-danger">{error}</p>}
    <button className="ks-primary" disabled={ops.busy}>{remove ? '移除密码' : '保存设置'}</button>
    {confirm && <Confirm title="移除本地密码" text="移除后，登录此系统账号的人可自动解锁 Key 数据，自动锁定会同时关闭。"
      label="确认移除" confirm={submit} cancel={() => setConfirm(false)} />}
  </form>
}
