/** @jsxImportSource preact */
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, errMsg, type Field, type Group } from "../api";
import { NOTES_ROLE, RAW_INFO_ROLE } from "../biz";
import { newRecordForm, toRecordInput } from "../recordForm";
import { Modal } from "./ui";

export function BatchImportDialog(props: {
  group: Group;
  fields: Field[];
  me: string;
  onClose: () => void;
  onImported: (count: number, skipped: number) => void;
}) {
  const [text, setText] = useState("");
  const [shown, setShown] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { input.current?.focus(); }, []);
  const count = text.split(/\r\n?|\n/).filter((line) => line.trim()).length;
  const notes = props.fields.find((f) => !f.archived && f.role === NOTES_ROLE && f.type === "textarea");
  const rawInfo = props.fields.find((f) => !f.archived && f.role === RAW_INFO_ROLE && f.type === "secret");
  const close = () => { if (!saving.current) props.onClose(); };

  const save = async () => {
    if (!count || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const defaults = newRecordForm(props.group.id, false, props.fields, props.me);
      const { group_id, fields } = toRecordInput(defaults, props.fields);
      const { created, skipped } = await api.importRecords(group_id, text, fields);
      props.onImported(created.length, skipped);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return <Modal title={`批量导入到「${props.group.name}」`} onClose={close} testid="batch-import">
    <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div id="batch-import-formats" class="batch-import-formats">
        <div><code>邮箱----密码----2FA密钥</code>密钥后可加 <code>----</code> 或 <code>----附加信息</code>。</div>
        <div><code>邮箱|密码|令牌|客户端 ID</code>只提取邮箱作用户名。{rawInfo ? `整行保存到「${rawInfo.name}」。` : "原始信息字段未启用。"}</div>
      </div>
      <label for="batch-import-text">每行一条，可混合粘贴，忽略空行，最多 500 条。</label>
      <textarea class={shown ? "" : "masked-input"} ref={input} id="batch-import-text" data-testid="batch-import-text"
        aria-describedby="batch-import-formats batch-import-notes"
        autoComplete="off" autoCapitalize="none" spellcheck={false} readOnly={busy} value={text}
        onPaste={() => requestAnimationFrame(() => input.current?.scrollTo({ left: 0 }))}
        onInput={(e) => { setText(e.currentTarget.value); setError(""); }} />
      <div id="batch-import-notes" class="batch-import-notes muted">
        <div>同批或库内（含已删除）用户名重复时自动跳过，不覆盖已有记录。</div>
        <div>{notes ? `「${notes.name}」会保存整行原文，包含密码和令牌，可搜索和导出。` : "备注字段未启用，原文不会写入备注。"}</div>
      </div>
      {error && <p class="err" role="alert">{error}</p>}
      <div class="actions">
        <button type="button" onClick={() => setShown(!shown)}>{shown ? "隐藏内容" : "显示内容"}</button>
        <button type="submit" class="primary" data-testid="batch-import-submit" disabled={busy || !count}>
          {busy ? "导入中…" : count ? `导入 ${count} 条记录` : "导入记录"}
        </button>
        <button type="button" onClick={close} disabled={busy}>取消</button>
      </div>
    </form>
  </Modal>;
}
