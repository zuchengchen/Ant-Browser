/** @jsxImportSource preact */
import { useEffect, useState } from "preact/hooks";
import { api, errMsg, fmtTime, type DraftSummary } from "../api";
import { displayUsername } from "../biz";
import { openSyncCenter } from "../navigation";
import { Modal } from "./ui";

export function DraftRows(props: {
  drafts: DraftSummary[];
  busy?: boolean;
  onRestore: (draft: DraftSummary) => void;
  onDelete: (draft: DraftSummary) => void;
}) {
  return <div class="draft-list">{props.drafts.map((draft) => (
    <div class="draft-row" data-testid="draft-row" data-draft-id={draft.id} key={draft.id}>
      <div><strong>{displayUsername(draft) || "（未填写用户名）"}</strong><div class="muted">{draft.record_id === null ? "新建记录" : "编辑记录"} · {fmtTime(draft.updated_at)}</div></div>
      <div class="row">
        <button type="button" class="small" data-testid="restore-draft" disabled={props.busy} onClick={() => props.onRestore(draft)}>恢复草稿</button>
        <button type="button" class="small" data-testid="draft-versions" disabled={props.busy} onClick={() => openSyncCenter({ draft: draft.id })}>历史版本</button>
        <button type="button" class="small danger" data-testid="delete-draft" disabled={props.busy} onClick={() => props.onDelete(draft)}>删除草稿</button>
      </div>
    </div>
  ))}</div>;
}

export function DraftsDialog(props: { onClose: () => void; onRestore: (draft: DraftSummary) => void }) {
  const [drafts, setDrafts] = useState<DraftSummary[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api.drafts().then(setDrafts).catch((e) => setError(errMsg(e)));
  useEffect(() => { void load(); }, []);
  const remove = async (draft: DraftSummary) => {
    if (!confirm("确认移除这份草稿？已保存的历史版本仍会保留。")) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteDraft(draft.id, draft.revision);
      await load();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return <Modal title="未保存的草稿" testid="drafts-dialog" onClose={props.onClose}>
    <p class="muted">草稿自动备份，仅当前账号可见。恢复后确认内容，再保存为正式记录。</p>
    {error && <div class="err">{error}</div>}
    {drafts === null ? <p>正在读取草稿…</p> : drafts.length === 0 ? <p>暂无未保存的草稿</p> :
      <DraftRows drafts={drafts} busy={busy} onRestore={props.onRestore} onDelete={remove} />}
  </Modal>;
}
