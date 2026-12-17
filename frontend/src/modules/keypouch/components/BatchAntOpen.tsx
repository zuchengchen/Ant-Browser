/** @jsxImportSource preact */
import { desktop } from "../desktop";
import { toast } from "./ui";
import { useCallback, useEffect, useState } from "preact/hooks";
import { api, ApiError, errMsg, type AntDevice, type AntInstanceTicket, type RecordItem } from "../api";
import { antFailureReason, antLink } from "../antRuntime";

export type AntBatchRecord = Pick<RecordItem, "id" | "username">;
type Result = { id: number; status: "opened" | "failed" | "skipped"; message: string };

function OpenRecord({ record, deviceId, onResult }: {
  record: AntBatchRecord; deviceId: string; onResult: (result: Result) => void;
}) {
  const [ticket, setTicket] = useState<AntInstanceTicket | null>(null);
  const [offline, setOffline] = useState(false);
  const id = record.id;
  useEffect(() => {
    let alive = true;
    let issued = "";
    let timer: number | undefined;
    let request: AbortController;
    const advance = async () => {
      request = new AbortController();
      const timeout = window.setTimeout(() => request.abort(), 6000);
      let delay = 1500;
      try {
        const receipt = issued
          ? (await api.antInstanceOpen(id, deviceId, request.signal)).instance
          : await api.antCreateOpenInstance(id, deviceId, request.signal);
        if (!alive) return;
        setOffline(false);
        if (!receipt || receipt.gpt_login || receipt.device_id !== deviceId || (issued && receipt.ticket !== issued)) {
          onResult({ id, status: "failed", message: "本次打开请求已失效" });
          return;
        }
        switch (receipt.status) {
          case "opened":
            onResult({ id, status: "opened", message: receipt.credential_status === "failed" ? "已打开，GPT 凭据同步失败" : "已打开" });
            return;
          case "failed":
            onResult({ id, status: "failed", message: antFailureReason(receipt.reason) });
            return;
          case "expired":
          case "invalidated":
            onResult({ id, status: "failed", message: receipt.status === "expired" ? "本次打开请求已过期" : "本次打开请求已失效" });
            return;
          case "pending":
          case "claimed": {
            const launch = !issued && receipt.status === "pending";
            issued = receipt.ticket;
            setTicket(receipt);
            if (launch) await desktop().KeyDesktopLink(antLink("create-open", issued));
          }
        }
      } catch (error) {
        if (!alive) return;
        if (error instanceof ApiError && error.status < 500 && error.status !== 408 && error.status !== 429) {
          onResult({ id, status: "failed", message: errMsg(error) });
          return;
        }
        setOffline(true);
        delay = 3000;
      } finally {
        window.clearTimeout(timeout);
      }
      timer = window.setTimeout(advance, delay);
    };
    void advance();
    return () => {
      alive = false;
      request.abort();
      window.clearTimeout(timer);
    };
  }, [id, deviceId, onResult]);

  return <>
    <p class="batch-ant-current" role="status" data-testid="batch-ant-current">
      <strong>{record.username}</strong> · {offline ? "连接中断，正在重试…" : !ticket ? "正在请求打开…" :
        ticket.status === "claimed" ? "Ant 正在打开实例…" : "等待本机 Ant Browser 接收"}
    </p>
    <div class="ant-controls">
      {ticket && <button class="link" type="button" data-testid="batch-ant-link" onClick={() => desktop().KeyDesktopLink(antLink("create-open", ticket.ticket)).catch((e) => toast(errMsg(e)))}>手动打开当前实例</button>}
      <button type="button" class="small" onClick={() => onResult({ id, status: "skipped", message: "已跳过，打开结果未确认" })}>跳过此条</button>
    </div>
  </>;
}

export function BatchAntOpen({ records, device, onClose }: {
  records: AntBatchRecord[]; device: AntDevice; onClose: () => void;
}) {
  const [results, setResults] = useState<Result[]>([]);
  const [stopped, setStopped] = useState(false);
  const current = records[results.length];
  const finish = useCallback((result: Result) => {
    // A late receipt after a skip must never advance the next record.
    setResults((previous) => records[previous.length]?.id === result.id ? [...previous, result] : previous);
  }, [records]);
  const opened = results.filter((r) => r.status === "opened").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.length - opened - failed;
  return <>
    <p role="status" data-testid="batch-ant-progress">
      {device.label} · 共 {records.length} 条，已打开 {opened} 条，失败 {failed} 条{skipped > 0 && `，跳过 ${skipped} 条`}
    </p>
    {current && !stopped && <OpenRecord key={current.id} record={current} deviceId={device.device_id} onResult={finish} />}
    {stopped && <p role="status">已停止。还有 {records.length - results.length} 条未确认打开结果。</p>}
    {results.length > 0 && <ul class="batch-ant-results" data-testid="batch-ant-results">
      {results.map((result, index) => <li key={result.id}>
        <strong>{records[index].username}</strong> · <span class={result.status === "failed" ? "err" : ""}>{result.message}</span>
      </li>)}
    </ul>}
    <div class="actions">
      {current && !stopped
        ? <button type="button" onClick={() => setStopped(true)}>停止批量打开</button>
        : <button type="button" onClick={onClose}>关闭</button>}
    </div>
  </>;
}
