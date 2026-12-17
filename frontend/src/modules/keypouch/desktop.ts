export interface DesktopStatus {
  state: "signed_out" | "locked" | "auth" | "online" | "offline" | "paused" | "recovery" | "syncing" | "error";
  pending: number;
  downloads?: number;
  initializing: boolean;
  imported: number;
  conflicts: number;
  scheduling?: number;
  schedulingNeedsReview?: number;
  last: string;
  error: string;
  site: string;
  passwordSet: boolean;
  minutes: number;
  username: string;
}

export function syncError(status: DesktopStatus) {
  if (!status.initializing || (status.state !== "offline" && status.state !== "error")) return status.error;
  const reason = status.error || (status.state === "offline"
    ? "无法连接 KeyPouch，请检查网络。"
    : "同步失败，请检查本机存储和站点连接。");
  return reason + " 系统会自动重试。";
}

interface KeyBridge {
  KeyDesktopRequest(method: string, path: string, body: string): Promise<{ status: number; body: string }>;
  KeyDesktopStatus(): Promise<DesktopStatus>;
  KeyDesktopControl(action: string, payload: string): Promise<string>;
  KeyDesktopOpen(record: number): Promise<void>;
  KeyDesktopRefund(record: number): Promise<boolean>;
  KeyDesktopRefundProgress(record: number): Promise<void>;
  KeyDesktopBeginBatch(): Promise<string>;
  KeyDesktopOpenBatch(record: number, batch: string): Promise<void>;
  KeyDesktopCancelBatch(batch: string): Promise<void>;
  KeyDesktopRunning(): Promise<number[]>;
  KeyDesktopLink(link: string): Promise<void>;
  KeyDesktopExport(name: string, content: string): Promise<void>;
}

export function desktop(): KeyBridge {
  const app = (window as Window & { go?: {main?: {App?: KeyBridge}} }).go?.main?.App;
  if (!app?.KeyDesktopRequest) throw new Error("未连接 Ant Browser 本地服务，请重启客户端。");
  return app;
}

export function listen<T>(event: string, receiver: (value: T) => void) {
  const runtime = (window as Window & { runtime?: {
    EventsOn?: (event: string, cb: (value: T) => void) => () => void;
    EventsOnMultiple?: (event: string, cb: (value: T) => void, count: number) => () => void;
  }}).runtime;
  if (runtime?.EventsOn) return runtime.EventsOn(event, receiver);
  return runtime?.EventsOnMultiple?.(event, receiver, -1);
}

export async function openLocal(id: number, batch?: string) {
  if (batch === undefined) await desktop().KeyDesktopOpen(id);
  else await desktop().KeyDesktopOpenBatch(id, batch);
  window.dispatchEvent(new Event("key:instance-opened"));
}

// Namespace UI preferences by the configured site. Numeric record/user IDs can
// legitimately refer to different accounts on another Key deployment.
let origin = "";
export function setOrigin(site: string) { origin = site; }
export function siteKey(key: string) { return origin + ":" + key; }

// Only physical interaction extends an idle timeout. Background queries,
// SSE and the running-profile poll must not keep a vault unlocked.
export function watchActivity() {
  let sent = 0;
  const active = (e: Event) => {
    const now = Date.now();
    if (!e.isTrusted || now - sent < 3000) return;
    sent = now;
    void Promise.resolve().then(() => desktop().KeyDesktopControl("activity", "{}")).catch(() => {});
  };
  const events = ["keydown", "pointerdown", "wheel"];
  events.forEach(name => document.addEventListener(name, active, {capture: true, passive: true}));
  return () => events.forEach(name => document.removeEventListener(name, active, true));
}
