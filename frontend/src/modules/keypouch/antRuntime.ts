import { useEffect, useState } from "preact/hooks";
import { desktop, siteKey } from "./desktop";


const EMPTY: ReadonlySet<number> = new Set();
export const antDeviceKey = (userId: number) => siteKey(`keymemo-ant-device-${userId}`);

export type AntIntent = "create-open" | "login-gpt";

export function antLink(action: AntIntent | "pair", id: string) {
  const command = action === "login-gpt" ? "login-gpt-in-instance" : action;
  return `ant-browser://keypouch/${command}/${encodeURIComponent(id)}`;
}

const failureReasons: Record<string, string> = {
  template_missing: "请打开新版 Ant Browser；若模板已移入回收站，请恢复原模板后重试。",
  profile_conflict: "本机已有冲突的实例，请在 Ant Browser 中核对。",
  group_conflict: "本机已有冲突的分组，请在 Ant Browser 中核对。",
  group_unavailable: "本机分组不可用，请在 Ant Browser 中核对分组。",
  profile_unavailable: "本机实例不可用。",
  storage_error: "本机无法保存实例。",
  conflict: "本机实例或分组存在冲突，请在 Ant Browser 中核对。",
  cancelled: "操作已取消。",
  create_failed: "本机未能创建实例。",
  open_failed: "本机未能打开实例，请重试。",
  focus_failed: "未能将实例窗口切到前台，请重试。",
  outlook_open_failed: "实例已启动，未能打开 Outlook 登录页，请重试。",
  outlook_login_failed: "实例已启动，Outlook 登录凭据准备失败，请重试。",
};

export function antFailureReason(reason?: string) {
  return failureReasons[reason ?? ""] ?? "本机未能完成请求。";
}

export function rememberAntDevice(userId: number, device: string) {
  const key = antDeviceKey(userId);
  if (device) localStorage.setItem(key, device);
  else localStorage.removeItem(key);
}

// The browser may still be running when Key is offline. Read only native status.
export function useOpenAntRecords(enabled: boolean): ReadonlySet<number> {
  const [open, setOpen] = useState(EMPTY);
  useEffect(() => {
    setOpen(EMPTY);
    if (!enabled) return;
    let active = true;
    let running = false;
    let pending = false;
    let previous = EMPTY;
    let timer: number | undefined;
    const refresh = async () => {
      window.clearTimeout(timer);
      if (!active || document.hidden) return;
      // Each batch completion fires an event. Share one native scan and catch up once.
      if (running) {
        pending = true;
        return;
      }
      running = true;
      pending = false;
      let ids: number[];
      try {
        ids = await desktop().KeyDesktopRunning();
      } catch {
        ids = [];
      }
      running = false;
      if (!active || document.hidden) return;
      if (pending) return void refresh();
      if (ids.length !== previous.size || ids.some((id) => !previous.has(id))) {
        previous = ids.length ? new Set(ids) : EMPTY;
        setOpen(previous);
      }
      timer = window.setTimeout(refresh, 3000);
    };
    void refresh();
    window.addEventListener("key:instance-opened", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("key:instance-opened", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled]);
  return enabled ? open : EMPTY;
}
