/** @jsxImportSource preact */
import { useEffect, useState } from "preact/hooks";
import { api, errMsg, type OutlookMailboxStock } from "../api";
import { Modal, toast } from "./ui";

export function OutlookMailboxesPage({ revision }: { revision: number }) {
  const [editing, setEditing] = useState(false);
  const [shown, setShown] = useState(false);
  const [text, setText] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [stock, setStock] = useState<OutlookMailboxStock | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setLoadError("");
    api.outlookMailboxes(offset)
      .then((result) => { if (current) setStock(result); })
      .catch((e) => { if (current) setLoadError(errMsg(e)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [offset, revision, reload]);

  const importMailboxes = async () => {
    if (importing || !text.trim()) return;
    setImporting(true);
    setImportError("");
    try {
      const { added, duplicates } = await api.importOutlookMailboxes(text);
      setText("");
      setEditing(false);
      setShown(false);
      setOffset(0);
      setReload((value) => value + 1);
      toast(`已入库 ${added} 条${duplicates ? `，跳过 ${duplicates} 条重复邮箱` : ""}`);
    } catch (e) {
      setImportError(errMsg(e));
    } finally {
      setImporting(false);
    }
  };

  const total = stock ? stock.available + stock.used : 0;
  return <div class="page outlook-mailboxes" data-testid="outlook-mailboxes-page">
    <div class="row">
      <h2>OL 邮箱库</h2>
      <span class="spacer" />
      <button type="button" class="primary" data-testid="outlook-mailboxes-add" onClick={() => setEditing(true)}>批量入库</button>
    </div>
    {editing && <Modal title="批量入库" testid="outlook-mailboxes-dialog" onClose={() => { if (!importing) { setEditing(false); setShown(false); } }}>
      <form onSubmit={(e) => { e.preventDefault(); void importMailboxes(); }}>
        <label for="outlook-mailboxes-text">每行一条 <code>邮箱----密码</code>，附加信息可用 Tab 分隔</label>
        <textarea autoFocus class={shown ? "" : "masked-input"} id="outlook-mailboxes-text" data-testid="outlook-mailboxes-text" value={text}
          autoComplete="off" autoCapitalize="none" spellcheck={false} readOnly={importing}
          onInput={(e) => { setText(e.currentTarget.value); setImportError(""); }} />
        {importError && <p class="err" role="alert">{importError}</p>}
        <div class="actions">
          <button type="button" onClick={() => setShown(!shown)}>{shown ? "隐藏内容" : "显示内容"}</button>
          <button type="button" disabled={importing} onClick={() => { setEditing(false); setShown(false); }}>取消</button>
          <button type="submit" class="primary" data-testid="outlook-mailboxes-import" disabled={importing || !text.trim()}>
            {importing ? "入库中…" : "批量入库"}
          </button>
        </div>
      </form>
    </Modal>}
    <section aria-label="邮箱库存" aria-busy={loading}>
      {loadError && <div class="err" role="alert">{loadError} <button type="button" class="small" onClick={() => setReload((value) => value + 1)}>重试</button></div>}
      {loading && !stock && <p class="muted">加载中…</p>}
      {stock && <>
        <p class="muted" data-testid="outlook-mailboxes-stock" aria-live="polite">可用 {stock.available} 条 · 已领用 {stock.used} 条</p>
        {stock.items.length > 0 && <table>
          <thead><tr><th scope="col">邮箱</th><th scope="col">状态</th></tr></thead>
          <tbody>
            {stock.items.map((mailbox) => <tr key={mailbox.id} data-testid="outlook-mailbox-row">
              <td>{mailbox.email}</td>
              <td class={mailbox.used ? "muted" : "ok"}>{mailbox.used ? "已领用" : "可用"}</td>
            </tr>)}
          </tbody>
        </table>}
        {total > stock.page_size && <div class="actions">
          <button type="button" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - stock.page_size))}>上一页</button>
          <button type="button" disabled={loading || offset + stock.page_size >= total} onClick={() => setOffset(offset + stock.page_size)}>下一页</button>
        </div>}
      </>}
    </section>
  </div>;
}
