/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { errMsg, type RecordItem } from "../api";
import { desktop, openLocal } from "../desktop";
import { Modal } from "./ui";

export interface LocalBatch {
  records: Pick<RecordItem, "id" | "username">[];
  action: "open" | "create";
}

export function BatchLocalInstances({ records, action, onClose }: LocalBatch & { onClose: () => void }) {
  const [results, setResults] = useState<{ error: string }[]>([]);
  const [stopped, setStopped] = useState(false);
  const stop = useRef(false);
  const verb = action === "open" ? "打开" : "创建";
  const current = records[results.length];
  const running = current && !stopped;
  const failed = results.filter((result) => result.error).length;
  useEffect(() => {
    let active = true;
    void (async () => {
      for (const { id } of records) {
        if (stop.current || !active) break;
        let error = "";
        try {
          if (action === "open") await openLocal(id);
          else await desktop().KeyDesktopCreate(id);
        } catch (e) {
          error = errMsg(e) || "操作失败，请重试";
        }
        if (active) setResults((prev) => [...prev, { error }]);
      }
      if (active && stop.current) setStopped(true);
    })();
    return () => { active = false; };
  }, [records, action]);

  const finish = () => {
    if (running) stop.current = true;
    else onClose();
  };

  return (
    <Modal title={`批量${verb}实例`} testid="batch-ant-dialog" onClose={finish}>
      <p role="status" data-testid="batch-ant-progress">
        共 {records.length} 条 · 已{verb} {results.length - failed} 条 · 失败 {failed} 条
      </p>
      {running && <p class="batch-ant-current" data-testid="batch-ant-current">
        正在{verb} {current.username}
      </p>}
      {stopped && current && <p>已停止，剩余 {records.length - results.length} 条未处理。</p>}
      <ul class="batch-ant-results" data-testid="batch-ant-results">
        {results.map(({ error }, i) => (
          <li key={records[i].id}>{records[i].username} · <span class={error ? "err" : "ok"}>{error || "已" + verb}</span></li>
        ))}
      </ul>
      <div class="actions">
        <button type="button" onClick={finish}>{running ? "完成当前实例后停止" : "关闭"}</button>
      </div>
    </Modal>
  );
}
