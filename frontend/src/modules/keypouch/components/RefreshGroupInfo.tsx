/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { api, errMsg, type RecordInfoProgress } from "../api";
import { siteKey } from "../desktop";

export function RefreshGroupInfo({ group, userId, revision, onChanged }: { group: number | "deleted"; userId: number; revision: number; onChanged: () => void }) {
  const monitorKey = siteKey(`keymemo-record-info-batch-${userId}-${group}`);
  const [monitoring, setMonitoring] = useState(() => sessionStorage.getItem(monitorKey) === "1");
  const [status, setStatus] = useState<RecordInfoProgress | null>(null);
  const [action, setAction] = useState<"start" | "check" | null>(null);
  const [error, setError] = useState("");
  const requesting = useRef(false);

  useEffect(() => {
    if (action || !monitoring) return;
    let active = true;
    const read = async () => {
      try {
        const next = await api.recordInfoBatchStatus(group);
        if (!active) return;
        setStatus(next);
        if (next.running) {
          setError("");
          timer = window.setTimeout(read, 1000);
          return;
        }
        sessionStorage.removeItem(monitorKey);
        setMonitoring(false);
        if (next.updated || !next.started_at) onChanged();
        setError(next.started_at ? "" : "服务已重启，可重新开始批量更新");
      } catch (e) {
        if (!active) return;
        setError(`进度读取失败，正在重试：${errMsg(e)}`);
        timer = window.setTimeout(read, 2000);
      }
    };
    let timer = window.setTimeout(read, 1000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [group, revision, action, monitoring, monitorKey, onChanged]);

  const request = async (kind: "start" | "check") => {
    if (requesting.current || monitoring) return;
    requesting.current = true;
    setAction(kind);
    setError("");
    try {
      const next = await (kind === "start" ? api.startRecordInfoBatch(group) : api.recordInfoBatchStatus(group));
      setStatus(next);
      if (next.running) {
        sessionStorage.setItem(monitorKey, "1");
        setMonitoring(true);
      } else if (next.updated) {
        onChanged();
      }
    } catch (e) {
      setError(errMsg(e));
    } finally {
      requesting.current = false;
      setAction(null);
    }
  };
  const done = status ? status.updated + status.unchanged + status.skipped + status.failed : 0;
  return <>
    <button type="button" data-testid="refresh-all-info" disabled={action !== null || monitoring}
      title="需联网。从 mofa 读取本组所有账号的信息和调度状态，包含搜索和筛选之外的记录" onClick={() => request("start")}>
      {action === "start" || monitoring ? "正在批量更新…" : "一键更新本组账号"}
    </button>
    {!monitoring && <button type="button" class="small" data-testid="refresh-all-progress" disabled={action !== null} onClick={() => request("check")}>
      {action === "check" ? "正在读取进度…" : "查看更新进度"}
    </button>}
    {status?.started_at && <span class="muted" role="status" data-testid="refresh-all-status">
      {status.running ? `已检查 ${done}/${status.total} 条` : status.total ? "批量更新完成" : "没有待检查的账号"}
      {status.total > 0 && ` · 已更新 ${status.updated} · 已是最新 ${status.unchanged} · 跳过 ${status.skipped} · 失败 ${status.failed}`}
    </span>}
    {status && !status.started_at && !error && <span class="muted" role="status">尚无批量更新记录</span>}
    {error && <span class="err" role="alert">{error}</span>}
  </>;
}
