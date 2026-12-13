/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { api, errMsg, type RecordInfoProgress } from "../api";

export function RefreshGroupInfo({ group, revision, onChanged }: { group: number | "deleted"; revision: number; onChanged: () => void }) {
  const [status, setStatus] = useState<RecordInfoProgress | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const posting = useRef(false);
  const previous = useRef<RecordInfoProgress | null>(null);

  useEffect(() => {
    if (starting) return;
    let active = true;
    let timer = 0;
    const read = async () => {
      try {
        const next = await api.recordInfoBatchStatus(group);
        if (!active || posting.current) return;
        const wasRunning = previous.current?.running;
        previous.current = next;
        setStatus(next);
        if (wasRunning && !next.running) {
          if (next.updated || !next.started_at) onChanged();
          setError(next.started_at ? "" : "服务已重启，可重新开始批量更新");
        }
        if (next.running) {
          setError("");
          timer = window.setTimeout(read, 1000);
        }
      } catch (e) {
        if (!active || posting.current || !previous.current?.running) return;
        setError(`进度读取失败，正在重试：${errMsg(e)}`);
        timer = window.setTimeout(read, 2000);
      }
    };
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [group, revision, starting, status?.started_at, onChanged]);

  const start = async () => {
    if (posting.current || previous.current?.running) return;
    posting.current = true;
    setStarting(true);
    setError("");
    try {
      const next = await api.startRecordInfoBatch(group);
      previous.current = next;
      setStatus(next);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      posting.current = false;
      setStarting(false);
    }
  };
  const done = status ? status.updated + status.unchanged + status.skipped + status.failed : 0;
  return <>
    <button type="button" data-testid="refresh-all-info" disabled={starting || status?.running}
      title="需联网。从 mofa 读取本组所有账号的信息和调度状态，包含搜索和筛选之外的记录" onClick={start}>
      {starting || status?.running ? "正在批量更新…" : "一键更新本组账号"}
    </button>
    {status?.started_at && <span class="muted" role="status" data-testid="refresh-all-status">
      {status.running ? `已检查 ${done}/${status.total} 条` : status.total ? "批量更新完成" : "没有待检查的账号"}
      {status.total > 0 && ` · 已更新 ${status.updated} · 已是最新 ${status.unchanged} · 跳过 ${status.skipped} · 失败 ${status.failed}`}
    </span>}
    {error && <span class="err" role="alert">{error}</span>}
  </>;
}
