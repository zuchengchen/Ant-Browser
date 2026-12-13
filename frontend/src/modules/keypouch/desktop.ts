export interface DesktopStatus {
  state: "signed_out" | "locked" | "auth" | "online" | "offline" | "paused" | "recovery" | "syncing" | "error";
  pending: number;
  downloads?: number;
  conflicts: number;
  last: string;
  error: string;
  site: string;
  passwordSet: boolean;
  minutes: number;
  username: string;
}

interface KeyBridge {
  KeyDesktopRequest(method: string, path: string, body: string): Promise<{ status: number; body: string }>;
  KeyDesktopStatus(): Promise<DesktopStatus>;
  KeyDesktopControl(action: string, payload: string): Promise<string>;
  KeyDesktopOpen(record: number): Promise<void>;
  KeyDesktopCreate(record: number): Promise<void>;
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

export async function openLocal(id: number) {
  await desktop().KeyDesktopOpen(id);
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
