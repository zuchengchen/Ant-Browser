/** @jsxImportSource preact */
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { errMsg, type RecordItem } from "../api";
import { desktop, openLocal } from "../desktop";
import { Modal } from "./ui";

export interface LocalBatch {
  records: Pick<RecordItem, "id" | "username">[];
}

type Result = "opening" | "opened" | "stopped" | { error: string };

export function BatchLocalInstances({ records, onClose }: LocalBatch & { onClose: () => void }) {
  const [results, setResults] = useState<Result[]>([]);
  const [phase, setPhase] = useState<"starting" | "running" | "stopping" | "done">("starting");
  const [error, setError] = useState("");
  const cancel = useRef<() => void>();

  useLayoutEffect(() => {
    let active = true;
    let stopping = false;
    let batch = "";
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      if (active) {
        setPhase("stopping");
        setError("");
      }
      if (!batch) return;
      try {
        await desktop().KeyDesktopCancelBatch(batch);
      } catch (e) {
        if (active && batch) {
          stopping = false;
          setPhase("running");
          setError(errMsg(e) || "停止失败，请重试");
        }
      }
    };
    cancel.current = stop;
    const run = async () => {
      batch = await desktop().KeyDesktopBeginBatch();
      if (!batch) throw new Error("无法开始批量打开实例");
      try {
        if (!active) return;
        if (stopping) {
          setResults(records.map(() => "stopped"));
          return;
        }
        setPhase("running");
        const progress: Result[] = records.map(() => "opening");
        setResults(progress.slice());
        // Submit every record together. Ant's native launch gate owns the
        // running-instance limit. Preserve list order as each request settles.
        await Promise.all(records.map(async ({ id }, index) => {
          try {
            await openLocal(id, batch);
            progress[index] = "opened";
          } catch (e) {
            const message = errMsg(e);
            progress[index] = message === "已停止后续打开" ? "stopped" : { error: message || "打开失败，请重试" };
          }
          if (active) setResults(progress.slice());
        }));
      } finally {
        const id = batch;
        batch = "";
        await desktop().KeyDesktopCancelBatch(id);
      }
    };
    void run().catch((e) => {
      if (active) setError(errMsg(e) || "批量打开实例失败，请重试");
    }).finally(() => {
      if (active) setPhase("done");
    });
    return () => {
      active = false;
      void stop();
    };
  }, [records]);

  const finish = () => {
    if (phase === "done") onClose();
    else cancel.current?.();
  };
  const current = results.flatMap((result, i) => result === "opening" ? [records[i].username || "（空）"] : []);
  const opened = results.filter((result) => result === "opened").length;
  const stopped = results.filter((result) => result === "stopped").length;
  const failed = results.filter((result) => typeof result === "object").length;

  return (
    <Modal title="批量打开实例" testid="batch-ant-dialog" onClose={finish}>
      <p role="status" data-testid="batch-ant-progress">
        共 {records.length} 条 · 已打开 {opened} 条 · 失败 {failed} 条
      </p>
      {error && <p class="err" role="alert">{error}</p>}
      {current.length > 0 && <p class="batch-ant-current" data-testid="batch-ant-current">
        正在打开 {current.join("、")}
      </p>}
      {phase === "done" && stopped > 0 && <p>已停止，剩余 {stopped} 条未处理。</p>}
      <ul class="batch-ant-results" data-testid="batch-ant-results">
        {results.map((result, i) => result !== "opening" && (
          <li key={records[i].id}>{records[i].username || "（空）"} · {typeof result === "object"
            ? <span class="err">{result.error}</span>
            : result === "stopped" ? <span class="muted">已停止</span> : <span class="ok">已打开</span>}
          </li>
        ))}
      </ul>
      <div class="actions">
        <button type="button" onClick={finish} disabled={phase === "stopping"}>
          {phase === "done" ? "关闭" : phase === "stopping" ? "等待进行中的实例完成…" : "停止后续打开"}
        </button>
      </div>
    </Modal>
  );
}
