/** @jsxImportSource preact */
import { useState } from "preact/hooks";
import { api, errMsg } from "../api";
import { desktop, syncError, type DesktopStatus } from "../desktop";
import { openSyncCenter } from "../navigation";

export function InitialSync({ status, refresh, onLogout }: {
  status: DesktopStatus;
  refresh: () => Promise<unknown>;
  onLogout: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const paused = status.state === "paused";
  const reviewing = status.state === "recovery";
  const failed = status.state === "offline" || status.state === "error";
  const run = async (action: "pause" | "resume" | "sync" | "logout") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "logout") {
        await api.logout();
        onLogout();
      } else {
        await desktop().KeyDesktopControl(action, "{}");
        await refresh();
      }
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="login initial-sync" data-testid="key-initializing" data-state={status.state}>
      <h1>{paused ? "首次同步已暂停" : reviewing ? "等待确认恢复范围" : failed ? "首次同步暂时中断" : "已登录，正在后台同步"}</h1>
      <p role="status" data-testid="key-imported">已同步 {status.imported.toLocaleString("zh-CN")} 条变更</p>
      {failed && <p class="err" role="alert" data-testid="key-init-error">{syncError(status)}</p>}
      <p class="muted">
        {reviewing ? status.error || "请前往同步中心核对网站和本机的数据差异。" :
          paused ? "进度已保存，恢复同步后会从这里继续。" : "同步完成后会自动显示账号列表。"}
        {" "}你可以先使用 Ant 的其他功能。
      </p>
      {error && <p class="err" role="alert">{error}</p>}
      <div class="row">
        {reviewing ? (
          <button class="primary" data-testid="key-init-recovery" onClick={() => openSyncCenter()}>核对差异</button>
        ) : paused ? (
          <button class="primary" disabled={busy} data-testid="key-init-resume" onClick={() => run("resume")}>恢复同步</button>
        ) : <>
          {failed && <button class="primary" disabled={busy} data-testid="key-init-retry" onClick={() => run("sync")}>立即重试</button>}
          <button disabled={busy} data-testid="key-init-pause" onClick={() => run("pause")}>暂停同步</button>
        </>}
        <button class="link" disabled={busy} data-testid="key-init-logout" onClick={() => run("logout")}>退出登录</button>
      </div>
    </section>
  );
}
