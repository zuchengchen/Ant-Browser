/** @jsxImportSource preact */
import { desktop, siteKey } from "../desktop";
import type { Ref } from "preact";
import { useEffect, useImperativeHandle, useRef, useState } from "preact/hooks";
import { api, ApiError, errMsg, type AntDevice, type AntInstanceTicket, type AntPairing } from "../api";
import { antDeviceKey, antFailureReason, antLink, rememberAntDevice, type AntIntent } from "../antRuntime";
import { BatchAntOpen, type AntBatchRecord } from "./BatchAntOpen";
import { Modal } from "./ui";

type Dialog = { step: "closed" | "launch" | "device" | "pair" } | { step: "ticket"; ticket: string } | { step: "batch"; device: AntDevice };
type Target =
  | { recordId: number; batchRecords?: never; actionRef?: Ref<AntBrowserHandle> }
  | { recordId?: never; batchRecords: AntBatchRecord[]; actionRef?: never };

export interface AntBrowserHandle {
  recordId: number;
  start: (intent: AntIntent) => void;
}

const actions = {
  "create-open": {
    title: "创建并打开 Ant 实例", device: "在此设备创建并打开",
    confirm: "短码一致，确认并打开", continue: "继续创建并打开", retry: "重试创建并打开",
  },
  "login-gpt": {
    title: "在 Ant 登录 GPT", device: "在此设备登录 GPT",
    confirm: "短码一致，确认并登录 GPT", continue: "继续登录 GPT", retry: "重试登录 GPT",
  },
};

const states: Record<AntInstanceTicket["status"], string> = {
  pending: "等待本机 Ant Browser 接收",
  claimed: "正在创建并打开本机实例",
  opened: "Ant 实例状态未知",
  failed: "创建并打开未完成",
  expired: "创建并打开请求已过期",
  invalidated: "创建并打开请求已失效",
};
const loginStates: Partial<typeof states> = {
  claimed: "正在打开已配置的 GPT 登录实例",
  failed: "未能启动 GPT 登录",
  expired: "GPT 登录请求已过期",
  invalidated: "GPT 登录请求已失效",
};
export function AntBrowser({ userId, recordId, canLoginGPT, outlookMailboxUsed, actionRef, initialIntent, restorePair = true, batchRecords, onClose }: Target & {
  userId: number; canLoginGPT?: boolean; outlookMailboxUsed?: boolean;
  initialIntent?: AntIntent; restorePair?: boolean; onClose?: () => void;
}) {
  const deviceKey = antDeviceKey(userId);
  const pairKey = recordId === undefined ? null : siteKey(`keymemo-ant-create-open-pair-${userId}-${recordId}`);
  const recordKey = siteKey(`keymemo-ant-record-${userId}`);
  const [device, setDevice] = useState(() => localStorage.getItem(deviceKey) ?? "");
  const [devices, setDevices] = useState<AntDevice[]>([]);
  const [choice, setChoice] = useState(device);
  const [pair, setPair] = useState<AntPairing | null>(null);
  const [intent, setIntent] = useState<AntIntent>(initialIntent ?? "create-open");
  const [ticket, setTicket] = useState<AntInstanceTicket | null>(null);
  const [runtime, setRuntime] = useState<{ ticket: string; state: "open" | "closed" } | null>(null);
  const [dialog, setDialog] = useState<Dialog>({ step: initialIntent ? "launch" : "closed" });
  const mode = dialog.step;
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const locked = useRef(false);
  const active = useRef(true);
  const revision = useRef(0);
  const status = ticket?.device_id === device ? ticket : null;
  const working = status?.status === "pending" || status?.status === "claimed";
  const labels = actions[intent];

  const run = async (task: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (e) {
      if (active.current) setError(errMsg(e));
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  };
  const showDevices = (list: AntDevice[]) => {
    setDevices(list);
    setChoice(list.some((d) => d.device_id === device) ? device : "");
    setRevoking(false);
    setDialog({ step: "device" });
  };
  const chooseDevices = async () => {
    const list = await api.antDevices();
    if (active.current) showDevices(list);
  };
  const create = async (id: string, action: AntIntent) => {
    if (!id || recordId === undefined) return;
    const next = await api.antCreateOpenInstance(recordId, id, action === "login-gpt");
    if (!active.current) return;
    revision.current++;
    rememberAntDevice(userId, id);
    sessionStorage.setItem(recordKey, String(recordId));
    setDevice(id);
    setChoice(id);
    setTicket(next);
    setDialog({ step: "ticket", ticket: next.ticket });
    setOffline(false);
    await desktop().KeyDesktopLink(antLink(action, next.ticket));
  };
  const openOnDevice = async (target: AntDevice, action: AntIntent) => {
    if (batchRecords) {
      rememberAntDevice(userId, target.device_id);
      setDialog({ step: "batch", device: target });
    } else {
      await create(target.device_id, action);
    }
  };
  const rememberPair = (p: AntPairing, action: AntIntent) => {
    if (!pairKey) return;
    sessionStorage.setItem(pairKey, action === "login-gpt" ? `login-gpt:${p.pair_id}` : p.pair_id);
    sessionStorage.setItem(recordKey, String(recordId));
  };
  const beginPair = async (action: AntIntent) => {
    const p = await api.antPair();
    if (!active.current) return;
    rememberPair(p, action);
    setPair(p);
    setDialog({ step: "pair" });
    await desktop().KeyDesktopLink(antLink("pair", p.pair_id));
  };
  const finishPair = async (p: AntPairing, action: AntIntent) => {
    const d = p.confirmed ? p : await api.antConfirm(p);
    if (!active.current) return;
    // Keep the intent through a failed network response, including after confirmation.
    await openOnDevice(d, action);
    if (active.current) {
      if (pairKey) sessionStorage.removeItem(pairKey);
      setPair(null);
    }
  };
  const resumePair = async (saved: string, action: AntIntent) => {
    let p: AntPairing;
    try {
      p = await api.antPairing(saved.replace(/^login-gpt:/, ""));
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
      if (active.current && pairKey) sessionStorage.removeItem(pairKey);
      return false;
    }
    if (active.current) {
      rememberPair(p, action);
      setPair(p);
      setDialog({ step: "pair" });
      if (p.confirmed) await finishPair(p, action);
    }
    return true;
  };
  const open = async (action: AntIntent) => {
    setIntent(action);
    setDialog({ step: "launch" });
    const saved = pairKey && sessionStorage.getItem(pairKey);
    if (saved && await resumePair(saved, action)) return;
    if (!active.current) return;
    const list = await api.antDevices();
    if (!active.current) return;
    const rememberedId = localStorage.getItem(deviceKey);
    const remembered = list.find((d) => d.device_id === rememberedId);
    if (remembered) await openOnDevice(remembered, action);
    else if (!list.length) await beginPair(action);
    else showDevices(list);
  };
  const start = (action: AntIntent) => run(() => open(action));
  // Only a single-record target can supply a ref for the row buttons.
  useImperativeHandle(actionRef ?? null, () => ({ recordId: recordId!, start }));
  useEffect(() => {
    active.current = true;
    const saved = pairKey && sessionStorage.getItem(pairKey);
    if (initialIntent) {
      void start(initialIntent);
    } else if (restorePair && saved) {
      const action = saved.startsWith("login-gpt:") ? "login-gpt" : "create-open";
      setIntent(action);
      void run(async () => { await resumePair(saved, action); });
    }
    return () => {
      active.current = false;
    };
  }, [recordId, userId, initialIntent]);
  useEffect(() => {
    if (mode === "closed") onClose?.();
  }, [mode, onClose]);
  useEffect(() => {
    if (!device || recordId === undefined) return;
    let alive = true;
    let timer: number | undefined;
    let expiry: number | undefined;
    let expiresAt = 0;
    let current: AbortController | undefined;
    const clearRuntime = () => {
      window.clearTimeout(expiry);
      expiresAt = 0;
      setRuntime(null);
    };
    const poll = async () => {
      window.clearTimeout(timer);
      current?.abort();
      if (!navigator.onLine) {
        current = undefined;
        clearRuntime();
        setOffline(true);
        return;
      }
      const req = new AbortController();
      current = req;
      const timeout = window.setTimeout(() => req.abort(), 6000);
      const ver = revision.current;
      const started = performance.now();
      let delay = 1800;
      try {
        const { instance } = await api.antInstanceOpen(recordId, device, req.signal);
        if (!alive || current !== req || revision.current !== ver) return;
        setTicket(instance);
        setOffline(false);
        const live = instance?.runtime;
        const remaining = (live?.valid_for_ms ?? 0) - (performance.now() - started);
        window.clearTimeout(expiry);
        if (instance?.status === "opened" && live && remaining > 0) {
          setRuntime({ ticket: instance.ticket, state: live.state });
          expiresAt = Date.now() + remaining;
          expiry = window.setTimeout(clearRuntime, remaining);
        } else {
          clearRuntime();
        }
        if (instance?.status === "opened") {
          const complete = instance.gpt_login
            ? instance.gpt_login === "started"
            : live?.state === "open" && remaining > 0 && instance.credential_status !== "failed";
          if (complete) {
            setDialog((shown) =>
              shown.step === "ticket" && shown.ticket === instance.ticket ? { step: "closed" } : shown,
            );
          }
          delay = 3000;
        } else if (instance?.status !== "pending" && instance?.status !== "claimed") {
          delay = 30000;
        }
      } catch {
        if (alive && current === req && revision.current === ver) {
          clearRuntime();
          setOffline(true);
        }
      } finally {
        window.clearTimeout(timeout);
        if (alive && current === req) {
          current = undefined;
          timer = window.setTimeout(poll, delay);
        }
      }
    };
    const resume = () => {
      if (Date.now() >= expiresAt) clearRuntime();
      void poll();
    };
    const onVisibility = () => { if (!document.hidden) resume(); };
    resume();
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    window.addEventListener("offline", resume);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      current?.abort();
      window.clearTimeout(expiry);
      window.clearTimeout(timer);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", resume);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [device, recordId, ticket?.ticket]);
  useEffect(() => {
    if (mode !== "pair" || !pair || pair.fingerprint) return;
    let alive = true;
    let timer: number;
    const poll = async () => {
      try {
        const p = await api.antPairing(pair.pair_id);
        if (!alive) return;
        setPair(p);
        if (p.fingerprint) return;
      } catch (e) {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 404) {
          if (pairKey) sessionStorage.removeItem(pairKey);
          setPair(null);
          setDialog({ step: "device" });
          setError("配对已过期，请重新配对本机。");
          return;
        }
      }
      timer = window.setTimeout(poll, 1000);
    };
    timer = window.setTimeout(poll, 450);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [mode, pair?.pair_id, pair?.fingerprint]);
  const chosenDevice = devices.find((d) => d.device_id === choice);
  const liveState = status?.status === "opened" && runtime?.ticket === status.ticket && !offline ? runtime.state : undefined;
  const instanceStatus = status && (
    <p role="status" data-testid="ant-instance-status">
      {liveState === "open" ? "Ant 实例已打开" : liveState === "closed" ? "Ant 实例已关闭" :
        (status.gpt_login ? loginStates[status.status] : undefined) ?? states[status.status]}
      {status.reason && ` · ${status.gpt_login && status.reason === "profile_unavailable" ?
        "请在本机 Ant 设置中选择可用的「GPT 登录实例」。" : antFailureReason(status.reason)}`}
    </p>
  );
  const receipts = status?.status === "opened" && (
    <>
      {status.credential_sync && (
        <p role="status" class={status.credential_status === "failed" ? "err" : "muted"} data-testid="ant-credential-status">
          {status.credential_status === "synced" ? (status.gpt_login ? "已取得本次 GPT 登录凭据" : "本次 GPT 凭据已同步") :
            status.credential_status === "failed" ? (status.gpt_login ? "GPT 凭据同步失败，请重试登录。" : "GPT 凭据同步失败，请重新创建并打开。") :
              "桌面端未确认本次 GPT 凭据同步。"}
        </p>
      )}
      {status.gpt_login && status.credential_status === "synced" && (
        <p role="status" class={status.gpt_login === "failed" ? "err" : "muted"} data-testid="ant-gpt-login-status">
          {status.gpt_login === "started" ? "已交给 Ant 登录 GPT，请在设置的登录实例中查看进度。" :
            status.gpt_login === "failed" ? "Ant 未能启动 GPT 登录。请确认目标实例已启用「登录 GPT」扩展，再重新打开实例并重试。" :
              "等待 Ant 启动 GPT 登录。"}
        </p>
      )}
    </>
  );
  return (
    <>
      {!initialIntent && <section class="ant-browser" data-testid="ant-browser" aria-label="Ant Browser">
        <div class="ant-controls ant-browser-actions">
          <button type="button" data-testid="ant-create-paired-instance" title="需联网。将此记录的 GPT 邮箱、密码、2FA 种子，以及 Outlook 邮箱、密码和接码地址同步到所选实例" disabled={busy} onClick={() => start("create-open")}>
            通过配对设备打开
          </button>
          {mode === "closed" && instanceStatus}
          {canLoginGPT && (
            <button type="button" data-testid="ant-login-gpt" title="需联网。在本机 Ant 设置的「GPT 登录实例」中使用这条记录登录" disabled={busy} onClick={() => start("login-gpt")}>
              在 Ant 登录 GPT
            </button>
          )}
        </div>
        {mode === "closed" && receipts}
        {mode === "closed" && !status?.credential_sync && <p class="muted">打开时会将本记录的 GPT 邮箱、密码、2FA 种子，以及 Outlook 邮箱、密码和接码地址同步到所选实例。</p>}
        {mode === "closed" && outlookMailboxUsed && <p class="muted">创建并打开后，点击该实例工具栏的「Outlook 登录」扩展开始登录。</p>}
        {mode === "closed" && error && <p role="alert" class="err">{error}</p>}
      </section>}
      {mode !== "closed" && (
        <Modal
          title={batchRecords ? "批量打开 Ant 实例" : labels.title}
          testid={batchRecords ? "batch-ant-dialog" : "ant-instance-dialog"}
          onClose={() => {
            if (!busy) setDialog({ step: "closed" });
          }}
        >
          {error && (
            <p role="alert" class="err">
              {error}
            </p>
          )}
          {mode === "launch" && (error
            ? <button disabled={busy} onClick={() => start(intent)}>{labels.retry}</button>
            : <p role="status">正在连接 Ant Browser…</p>)}
          {mode === "device" && (
            <>
              {devices.length > 0 && (
                <>
                  <label for="ant-instance-device">选择本机设备</label>
                  <select
                    id="ant-instance-device"
                    value={choice}
                    onChange={(e) => {
                      setChoice(e.currentTarget.value);
                      setRevoking(false);
                    }}
                  >
                    <option value="" disabled>
                      选择设备
                    </option>
                    {devices.map((d) => (
                      <option key={d.device_id} value={d.device_id}>
                        {d.label} · {d.fingerprint}
                      </option>
                    ))}
                  </select>
                  <div class="ant-controls">
                    <button disabled={busy || !chosenDevice} onClick={() => chosenDevice && run(() => openOnDevice(chosenDevice, intent))}>
                      {batchRecords ? "在此设备批量打开" : labels.device}
                    </button>
                    <button class="small" disabled={busy || !choice} onClick={() => setRevoking(true)}>
                      撤销配对
                    </button>
                  </div>
                </>
              )}
              {revoking && (
                <button
                  class="danger"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await api.antRevoke(choice);
                      if (!active.current) return;
                      if (choice === device) {
                        rememberAntDevice(userId, "");
                        setDevice("");
                        setTicket(null);
                      }
                      await chooseDevices();
                    })
                  }
                >
                  确认撤销此设备
                </button>
              )}
              <button disabled={busy} onClick={() => run(() => beginPair(intent))}>
                配对这台电脑
              </button>
            </>
          )}
          {mode === "pair" && pair && (
            <>
              {pair.fingerprint ? (
                <>
                  <p>{batchRecords ? `核对本机 Ant Browser 显示的短码。确认后将在这台设备上依次打开所选的 ${batchRecords.length} 条记录，并同步各自的登录凭据。` :
                    intent === "login-gpt" ? "核对本机 Ant Browser 显示的短码。确认后会在本机 Ant 设置的「GPT 登录实例」中使用这条记录登录。" :
                    "核对本机 Ant Browser 显示的短码。确认并打开后，此实例可保存该记录的 GPT 邮箱、密码、2FA 种子，以及 Outlook 邮箱、密码和接码地址。"}</p>
                  <p>
                    <strong data-testid="ant-fingerprint">{pair.fingerprint}</strong> · {pair.label}
                  </p>
                  <button disabled={busy} onClick={() => run(() => finishPair(pair, intent))}>
                    {pair.confirmed ? labels.continue : labels.confirm}
                  </button>
                </>
              ) : (
                <>
                  <p>等待本机返回配对短码。</p>
                  <button type="button" class="link" data-testid="ant-pair-link" onClick={() => run(() => desktop().KeyDesktopLink(antLink("pair", pair.pair_id)))}>
                    重新打开本机 Ant Browser
                  </button>
                </>
              )}
            </>
          )}
          {mode === "ticket" && (
            <>
              {instanceStatus}
              {receipts}
              {status?.status === "opened" && !liveState && <p class="muted">上次打开成功，等待桌面端回报当前状态。</p>}
              {status?.status === "pending" && (
                <p class="muted">
                  {status.gpt_login
                    ? "请使用 Ant 1.9.4-30 或更新版本，并在本机 Ant 设置中选择「GPT 登录实例」。升级后重启 Ant 和目标实例，再点击下方链接重试。"
                    : `请使用支持「${labels.title}」的新版 Ant Browser。`}
                </p>
              )}
              {working && status && (
                <button type="button" class="link" data-testid="ant-create-link" onClick={() => run(() => desktop().KeyDesktopLink(antLink(status.gpt_login ? "login-gpt" : "create-open", status.ticket)))}>
                  重新打开本机 Ant Browser
                </button>
              )}
              {!working && (status?.status !== "opened" || status.credential_status === "failed" || status.gpt_login === "failed") && (
                <button disabled={busy} onClick={() => run(() => create(device, intent))}>
                  {labels.retry}
                </button>
              )}
              <button
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await chooseDevices();
                  })
                }
              >
                选择其他设备
              </button>
            </>
          )}
          {offline && (
            <p role="status" class="muted">
              暂时无法读取打开结果，连接恢复后会自动更新。
            </p>
          )}
          {dialog.step === "batch" && batchRecords
            ? <BatchAntOpen records={batchRecords} device={dialog.device} onClose={() => setDialog({ step: "closed" })} />
            : <div class="actions">
                <button disabled={busy} onClick={() => setDialog({ step: "closed" })}>
                  关闭
                </button>
              </div>}
        </Modal>
      )}
    </>
  );
}
