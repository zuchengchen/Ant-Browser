import { useEffect, useRef, useState } from 'react'
import { ExternalLink, FolderOpen, RefreshCw } from 'lucide-react'
import { Alert, Button, ConfirmModal, FormItem, Input, Modal, Progress, Select, toast } from '../../shared/components'
import { useLayoutStore } from '../../store/layoutStore'
import { BrowserOpenURL, EventsOn } from '../../wailsjs/runtime/runtime'
import {
  applyAppUpdate,
  applyPendingAppUpdate,
  checkAppUpdateVersion,
  clearDownloadedAppUpdate,
  clearPendingAppUpdate,
  downloadAppUpdate,
  getAppUpdatePreferences,
  getDownloadedAppUpdate,
  getPendingAppUpdate,
  openUpdatePackageLocation,
  quitForAppUpdate,
  saveAppUpdatePreferences,
} from './api'
import { ProxyNodeSelect } from './ProxyNodeSelect'
import type { AppDownloadedUpdate, AppUpdateInfo, AppUpdatePreferences, UpdateChannel, UpdatePendingInfo, UpdateProgress } from './types'
import { resolveUpdateError } from './updateErrors'
import { useUpdateDownloadProxies } from './useUpdateDownloadProxies'

type ProxyMode = 'direct' | 'pool' | 'custom'

interface UpdateCheckModalProps {
  open: boolean
  onClose: () => void
  currentVersion: string
}

export function UpdateCheckModal({ open, onClose, currentVersion }: UpdateCheckModalProps) {
  const [info, setInfo] = useState<AppUpdateInfo | null>(null)
  const [channel, setChannel] = useState<UpdateChannel>('stable')
  const [version, setVersion] = useState('')
  const [proxyMode, setProxyMode] = useState<ProxyMode>('direct')
  const [proxyId, setProxyId] = useState('')
  const [customProxy, setCustomProxy] = useState('')
  const [downloaded, setDownloaded] = useState<AppDownloadedUpdate | null>(null)
  const [pending, setPending] = useState<UpdatePendingInfo | null>(null)
  const [progress, setProgress] = useState<UpdateProgress | null>(null)
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [confirmInstall, setConfirmInstall] = useState(false)
  const [ready, setReady] = useState(false)
  const [initialPreferences, setInitialPreferences] = useState<AppUpdatePreferences | null>(null)
  const autoInstall = useRef(false)
  const openRef = useRef(open)
  const { options: proxyOptions, ready: proxyOptionsReady } = useUpdateDownloadProxies(open)

  useEffect(() => {
    openRef.current = open
    if (!open) return

    let active = true
    setReady(false)
    setInitialPreferences(null)
    setInfo(null)
    setError('')
    setVersion('')
    setDownloaded(null)
    setPending(null)
    void getAppUpdatePreferences().then((saved) => {
      if (!active) return
      const isDirect = !saved.proxyConfig || saved.proxyConfig === '__direct__' || saved.proxyConfig.toLowerCase() === 'direct://'
      setChannel(saved.channel === 'preview' ? 'preview' : 'stable')
      setProxyMode(saved.proxyId ? 'pool' : isDirect ? 'direct' : 'custom')
      setProxyId(saved.proxyId)
      setCustomProxy(isDirect ? '' : saved.proxyConfig)
      const channel = saved.channel === 'preview' ? 'preview' : 'stable'
      useLayoutStore.getState().setUpdateChannel(channel)
      setInitialPreferences({ ...saved, channel })
      setReady(true)
    }).catch((reason) => {
      if (active) setError(resolveUpdateError(reason, '读取更新设置失败'))
    })
    void getDownloadedAppUpdate().then((result) => {
      if (active) setDownloaded(result ?? null)
    }).catch(() => {})
    void getPendingAppUpdate().then((result) => {
      if (active) setPending(result ?? null)
    }).catch(() => {})
    return () => { active = false }
  }, [open])

  useEffect(() => {
    if (!open || !ready || !initialPreferences) return
    const preferences = initialPreferences
    let active = true
    setChecking(true)
    void checkAppUpdateVersion(preferences, '').then((result) => {
      if (!active) return
      setInfo(result)
      if (result.ok) useLayoutStore.getState().setAppUpdateResult(preferences.channel, result.updateAvailable)
    }).catch((reason) => {
      if (active) setError(resolveUpdateError(reason, '检查更新失败'))
    }).finally(() => {
      if (active) setChecking(false)
    })
    return () => { active = false }
  }, [open, ready, initialPreferences])

  useEffect(() => {
    const offProgress = EventsOn('app:update:progress', (payload: UpdateProgress) => {
      if (!payload) return
      setProgress(payload)
      const complete = payload.phase === 'done'
      setDownloading(!complete && payload.phase !== 'error')
      if (complete) {
        void getDownloadedAppUpdate()
          .then((result) => {
            setDownloaded(result ?? null)
            if (result && autoInstall.current && openRef.current) setConfirmInstall(true)
          })
          .catch(() => {})
          .finally(() => { autoInstall.current = false })
      } else if (payload.phase === 'error') {
        autoInstall.current = false
      }
    })
    const offPending = EventsOn('app:update:pending', (payload: UpdatePendingInfo) => setPending(payload))
    return () => { offProgress(); offPending() }
  }, [])

  const preferences: AppUpdatePreferences = {
    proxyConfig: proxyMode === 'custom' ? customProxy.trim() : '',
    proxyId: proxyMode === 'pool' ? proxyId : '',
    channel,
  }
  const installedVersion = currentVersion || info?.currentVersion || '未知'
  const busy = checking || downloading || installing
  const updateAvailable = info?.ok === true && info.updateAvailable
  const canDownload = updateAvailable && !info.downloadError
  const localUpdate = downloaded ?? (pending && !pending.missing ? pending : null)
  const pendingNeedsRetry = !!pending && !pending.missing && pending.version === localUpdate?.version &&
    pending.installerPath === localUpdate?.installerPath
  const selectedLocalUpdate = !!localUpdate && (!info?.ok || localUpdate.version === info.latestVersion)
  const availableVersions = info?.versions ?? []

  function changeSettings() {
    setInfo(null)
    setVersion('')
    setError('')
    setProgress(null)
  }

  async function runCheck(targetVersion = '', save = true) {
    if (busy) return
    if (proxyMode === 'custom' && !preferences.proxyConfig) {
      setError('请输入代理地址。')
      return
    }
    if (proxyMode === 'pool' && !preferences.proxyId) {
      setError('请选择代理节点。')
      return
    }
    setError('')
    setProgress(null)
    setChecking(true)
    try {
      if (save) {
        await saveAppUpdatePreferences(preferences)
        useLayoutStore.getState().setUpdateChannel(preferences.channel)
      }
      const result = await checkAppUpdateVersion(preferences, targetVersion)
      setInfo(result)
      if (result.ok && !targetVersion) useLayoutStore.getState().setAppUpdateResult(preferences.channel, result.updateAvailable)
    } catch (reason) {
      setError(resolveUpdateError(reason, '检查更新失败'))
    } finally {
      setChecking(false)
    }
  }

  async function runDownload(installAfterDownload: boolean) {
    if (busy || !canDownload || !info) return
    setError('')
    setProgress({ phase: 'resolving', progress: 0, message: '准备下载更新包' })
    setDownloading(true)
    autoInstall.current = installAfterDownload
    try {
      await downloadAppUpdate(info.latestVersion, preferences)
    } catch (reason) {
      autoInstall.current = false
      setProgress(null)
      setDownloading(false)
      setError(resolveUpdateError(reason, '启动下载失败'))
    }
  }

  async function runInstall() {
    if (busy || !localUpdate) return
    setInstalling(true)
    setError('')
    try {
      if (pendingNeedsRetry) await applyPendingAppUpdate()
      else await applyAppUpdate(localUpdate.version)
      await quitForAppUpdate()
    } catch (reason) {
      void getPendingAppUpdate().then((result) => setPending(result ?? null)).catch(() => {})
      setError(resolveUpdateError(reason, '准备安装失败'))
      setInstalling(false)
    }
  }

  async function openLocation() {
    try {
      await openUpdatePackageLocation()
    } catch (reason) {
      toast.error(resolveUpdateError(reason, '打开文件位置失败'))
    }
  }

  async function clearDownloaded() {
    try {
      await clearDownloadedAppUpdate()
      setDownloaded(null)
      setProgress(null)
      setError('')
      setPending(await getPendingAppUpdate() ?? null)
    } catch (reason) {
      setError(resolveUpdateError(reason, '清除已下载包失败'))
    }
  }

  return (
    <>
      <Modal
        open={open && !confirmInstall}
        onClose={onClose}
        title="检测更新"
        ariaLabel="检测更新"
        closeButtonLabel="关闭检测更新"
        width="580px"
        footer={(
          <>
            <Button variant="ghost" onClick={onClose}>关闭</Button>
            {info?.releaseUrl && (
              <Button variant="secondary" onClick={() => BrowserOpenURL(info.releaseUrl)}>
                发布页 <ExternalLink className="h-4 w-4" />
              </Button>
            )}
            {selectedLocalUpdate ? (
              <Button onClick={() => setConfirmInstall(true)} disabled={busy} loading={installing}>退出并安装</Button>
            ) : canDownload ? (
              <Button onClick={() => { void runDownload(true) }} disabled={busy} loading={downloading}>下载并安装</Button>
            ) : (
              <Button onClick={() => { void runCheck(version) }} disabled={!ready || busy} loading={checking}>
                <RefreshCw className="h-4 w-4" /> 检查更新
              </Button>
            )}
          </>
        )}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm text-[var(--color-text-secondary)]">
            <span>当前版本 {installedVersion}</span>
            <span role="status">
              {checking
                ? '正在检查更新…'
                : info?.latestVersion
                  ? `${updateAvailable ? '可更新至' : '已发布'} v${info.latestVersion}`
                  : info?.ok ? (channel === 'preview' ? '暂无预览版' : '暂无可用更新') : null}
            </span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormItem label="更新通道">
              <Select value={channel} disabled={!ready || busy} onChange={(event) => {
                changeSettings()
                setChannel(event.target.value === 'preview' ? 'preview' : 'stable')
              }} options={[{ value: 'stable', label: '正式版' }, { value: 'preview', label: '预览版' }]} />
            </FormItem>
            <FormItem label="检查和下载代理">
              <Select value={proxyMode} disabled={!ready || busy} onChange={(event) => {
                changeSettings()
                setProxyMode(event.target.value as ProxyMode)
              }} options={[
                { value: 'direct', label: '直连' },
                { value: 'pool', label: '代理池节点' },
                { value: 'custom', label: '自定义代理地址' },
              ]} />
            </FormItem>
          </div>
          {proxyMode === 'pool' && (
            <FormItem label="代理节点">
              <ProxyNodeSelect
                value={proxyId}
                disabled={busy || !proxyOptionsReady}
                onChange={(value) => { changeSettings(); setProxyId(value) }}
                options={proxyOptions.map(({ proxy, latencyMs }) => ({
                  value: proxy.proxyId, label: proxy.proxyName || proxy.proxyId, latencyMs,
                }))}
              />
            </FormItem>
          )}
          {proxyMode === 'custom' && (
            <FormItem label="代理地址">
              <Input value={customProxy} type="password" autoComplete="off" disabled={busy} onChange={(event) => {
                changeSettings()
                setCustomProxy(event.target.value)
              }} placeholder="socks5://127.0.0.1:1080" />
            </FormItem>
          )}
          {availableVersions.length > 0 && (
            <FormItem label="版本">
              <Select value={version || info?.latestVersion || ''} disabled={busy}
                onChange={(event) => {
                  const selected = event.target.value
                  setVersion(selected)
                  void runCheck(selected, false)
                }}
                options={availableVersions.map(value => ({ value, label: `v${value}` }))}
              />
            </FormItem>
          )}
          {error || info?.error || info?.downloadError ? (
            <Alert type={error || info?.error ? 'error' : 'warning'} message={error || info?.error || info?.downloadError} />
          ) : null}
          {progress && progress.phase !== 'done' && (
            <div className="space-y-1">
              <Progress percent={progress.progress} status={progress.phase === 'error' ? 'error' : 'normal'} size="sm" />
              <p className="text-xs text-[var(--color-text-muted)]">{progress.message}</p>
            </div>
          )}
          {localUpdate && (
            <div className="flex min-w-0 items-center gap-3 rounded-lg border border-[var(--color-border-muted)] px-3 py-2">
              <span className="shrink-0 text-sm">已下载 v{localUpdate.version}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-[var(--color-text-muted)]" title={localUpdate.installerPath}>
                {localUpdate.installerPath}
              </span>
              {downloaded && (
                <Button size="sm" variant="ghost" className="shrink-0" onClick={() => { void openLocation() }}>
                  <FolderOpen className="h-4 w-4" /> 打开位置
                </Button>
              )}
              {downloaded && (
                <Button size="sm" variant="ghost" className="shrink-0" disabled={busy} onClick={() => { void clearDownloaded() }}>
                  清除
                </Button>
              )}
              {!selectedLocalUpdate && (
                <Button size="sm" variant="secondary" className="shrink-0" disabled={busy} onClick={() => setConfirmInstall(true)}>
                  安装
                </Button>
              )}
            </div>
          )}
          {!localUpdate && pending?.missing && (
            <Alert type="warning" message={(
              <div className="flex flex-wrap items-center gap-2">
                <span>上次下载的安装包已丢失，请重新下载。</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                  void clearPendingAppUpdate().then(() => setPending(null))
                    .catch((reason) => setError(resolveUpdateError(reason, '清除安装记录失败')))
                }}>清除记录</Button>
              </div>
            )} />
          )}
          {!selectedLocalUpdate && canDownload && (
            <Button size="sm" variant="secondary" disabled={busy} loading={downloading} onClick={() => { void runDownload(false) }}>
              仅下载
            </Button>
          )}
        </div>
      </Modal>
      <ConfirmModal
        open={confirmInstall && open}
        title="退出并安装更新"
        content="Ant Browser 将关闭后打开安装包。Windows 已安装版本将尝试在后台安装并启动新版本。"
        onClose={() => setConfirmInstall(false)}
        confirmText="退出并安装"
        onConfirm={() => { void runInstall() }}
      />
    </>
  )
}
