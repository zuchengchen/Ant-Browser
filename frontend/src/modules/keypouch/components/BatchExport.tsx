/** @jsxImportSource preact */
import { desktop } from "../desktop";
import { useEffect, useState } from "preact/hooks";
import { api, errMsg, fmtTime, type Field, type Group, type RecordItem } from "../api";
import { DEFAULT_SUBSCRIPTION, fmtValue, isBillingRole, OUTLOOK_PASSWORD_ROLE, PAYMENT_CARD_NUMBER_ROLE, RAW_INFO_ROLE, recordGroupName } from "../biz";
import { copyText, Modal } from "./ui";

export type BatchExportTarget = { ids: number[]; deleted: boolean; format: "fields" | "credentials" };

export function BatchExportDialog(props: BatchExportTarget & { fields: Field[]; groups: Group[]; onClose: () => void }) {
  const credentials = props.format === "credentials";
  const subscription = props.fields.find((f) => f.role === "subscription" && !f.archived);
  const options: { key: string; label: string; value: (r: RecordItem) => string }[] = [
    ...(subscription ? [{ key: `field:${subscription.id}`, label: subscription.name, value: (r: RecordItem) => String(r.fields[String(subscription.id)] || DEFAULT_SUBSCRIPTION) }] : []),
    { key: "username", label: "用户名", value: (r) => r.username },
    { key: "prefix", label: "用户名前缀", value: (r) => r.prefix },
    { key: "password", label: "密码", value: (r) => r.password ?? "" },
    { key: "totp", label: "2FA", value: (r) => r.totp_secret ?? "" },
    { key: "group", label: "分组", value: (r) => recordGroupName(r, props.groups) },
    ...props.fields.filter((f) => !f.archived && f !== subscription && f.role !== "official_key" &&
      f.role !== PAYMENT_CARD_NUMBER_ROLE && f.role !== OUTLOOK_PASSWORD_ROLE && f.role !== RAW_INFO_ROLE && !isBillingRole(f.role))
      .map((f) => ({ key: `field:${f.id}`, label: f.name, value: (r: RecordItem) => fmtValue(f, r.fields[String(f.id)]) })),
    { key: "creator", label: "记录人", value: (r) => r.created_by },
    { key: "created", label: "创建时间", value: (r) => fmtTime(r.created_at) },
    { key: "updated", label: "最后修改", value: (r) => fmtTime(r.updated_at) },
  ];
  const basic = ["username", "password", ...(subscription ? [`field:${subscription.id}`] : [])];
  const [selected, setSelected] = useState(new Set(basic));
  const [records, setRecords] = useState<RecordItem[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setRecords(null); setError("");
    void (async () => {
      const loaded: RecordItem[] = [];
      for (let i = 0; i < props.ids.length; i += 5) {
        if (!current) return;
        const batch = await Promise.all(props.ids.slice(i, i + 5).map((id) => api.record(id)));
        if (batch.some((r) => Boolean(r.deleted_at) !== props.deleted)) throw new Error("选中账号的删除状态已变化，请重新选择");
        loaded.push(...batch);
      }
      if (current) setRecords(loaded);
    })().catch((e) => { if (current) setError(errMsg(e)); });
    return () => { current = false; };
  }, [props.ids, props.deleted, attempt]);

  const columns = options.filter((o) => selected.has(o.key));
  const rows = records?.map((r) => credentials
    ? [r.username, r.password, r.totp_secret].join("----")
    : columns.map((o) => `${o.label}：${o.value(r)}`).join("\n")) ?? [];
  const multiline = credentials ? rows.findIndex((row) => /[\r\n]/.test(row)) : -1;
  const text = multiline >= 0 || (!credentials && !columns.length) ? "" : rows.join(credentials ? "\n" : "\n\n");
  const title = credentials ? `批量导出帐密（${props.ids.length} 个账号）` : `批量导出 ${props.ids.length} 个账号`;
  return <Modal title={title} onClose={props.onClose} testid="batch-export">
    {credentials ? <>
      <p>按列表顺序，每个账号一行。未填写的字段留空。</p>
      <p><code>用户名----密码----2FA种子</code></p>
      <p class="notice">导出内容包含明文密码和 2FA 种子，请妥善保管。</p>
      {multiline >= 0 && <p class="err" role="alert">选中的第 {multiline + 1} 个账号含换行符，无法按单行导出。请取消勾选该账号或使用「导出信息」。</p>}
    </> : <>
      <p class="muted">勾选需要导出的信息，账号之间以空行分隔。</p>
      <div class="row">
        <button onClick={() => setSelected(new Set(basic))}>简版帐密</button>
        <button onClick={() => setSelected(new Set(options.map((o) => o.key)))}>全选字段</button>
        <button onClick={() => setSelected(new Set())}>清空字段</button>
      </div>
      <div class="batch-export-fields">{options.map((o) => <label key={o.key}>
        <input type="checkbox" checked={selected.has(o.key)} onChange={() => setSelected((prev) => { const next = new Set(prev); if (!next.delete(o.key)) next.add(o.key); return next; })} />{o.label}
      </label>)}</div>
      {records && <p>已准备 {records.length} 个账号，选中 {columns.length} 项信息。</p>}
    </>}
    {error && <div role="alert" class="err">{error} <button onClick={() => setAttempt(attempt + 1)}>重试</button></div>}
    {!records && !error && <p>正在读取选中账号…</p>}
    <div class="actions">
      <button class="primary" data-testid="batch-export-copy" disabled={!text}
        onClick={() => copyText(text, `${rows.length} 个账号${credentials ? "的帐密" : "信息"}`)}>{credentials ? "复制帐密" : "复制选中信息"}</button>
      <button disabled={!text} onClick={() => {
        void desktop().KeyDesktopExport(credentials ? "帐密.txt" : "账号信息.txt", text)
          .catch((e) => setError(errMsg(e)));
      }}>下载 TXT</button>
      <button onClick={props.onClose}>关闭</button>
    </div>
  </Modal>;
}
