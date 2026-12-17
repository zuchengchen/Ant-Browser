/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { api, errMsg, fmtTime, type GPTPluginGrants } from "../api";
import { Modal } from "./ui";

interface RecordAccount { recordId: number; email: string }

// Use the same mailbox forms as the Ant extension, including Unicode and plus aliases.
export function isPluginEmail(email: string) {
  const parts = email.split("@");
  if (email.length > 254 || parts.length !== 2) return false;
  const [local, domain] = parts;
  const labels = domain.split(".");
  return local.length <= 64 && labels.length >= 2
    && local.split(".").every((atom) => /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u.test(atom))
    && labels.every((label) => /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?$/u.test(label));
}

export function GPTPluginAccess({ recordId, email }: RecordAccount) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!isPluginEmail(email)) return null;
  return <>
    <button ref={button} type="button" data-testid="gpt-plugin-access" onClick={() => setOpen(true)}>
      管理旧版 GPT 插件授权
    </button>
    {open && <GrantDialog recordId={recordId} email={email} onClose={() => {
      setOpen(false);
      button.current?.focus({ preventScroll: true });
    }} />}
  </>;
}

function GrantDialog({ recordId, email, onClose }: RecordAccount & { onClose: () => void }) {
  const [grants, setGrants] = useState<GPTPluginGrants | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef<AbortController | null>(null);

  const run = async (task: (signal: AbortSignal) => Promise<GPTPluginGrants>, message = "") => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await task(request.signal);
      if (request.signal.aborted) return;
      setGrants(result);
      setNotice(message);
    } catch (e) {
      if (!request.signal.aborted) setError(errMsg(e));
    } finally {
      if (pending.current === request) {
        pending.current = null;
        if (!request.signal.aborted) setBusy(false);
      }
    }
  };
  const load = () => run((signal) => api.gptPluginGrants(recordId, signal));
  useEffect(() => {
    void load();
    return () => pending.current?.abort();
  }, [recordId]);

  return (
    <Modal title="管理旧版 GPT 插件授权" testid="gpt-plugin-dialog" onClose={onClose}>
      <p class="gpt-grant-scope">
        联网后可查看或撤销 <bdi>{email}</bdi> 的旧版插件授权。
      </p>
      {error && <p class="err" role="alert">{error}</p>}
      {notice && <p class="ok" role="status">{notice}</p>}
      <h4 class="gpt-grant-heading">我已授权的实例</h4>
      {grants === null && busy && <p class="muted" role="status">正在读取授权…</p>}
      {grants === null && !busy && <button type="button" class="small" onClick={load}>重新读取授权</button>}
      {grants?.items.length === 0 && <p class="muted">尚未授权任何实例。</p>}
      {grants && grants.items.length > 0 && <ul class="gpt-grant-list">
            {grants.items.map((grant) => {
              const time = new Date(grant.created_at * 1000).toISOString();
              return <li key={grant.id} data-testid="gpt-grant-row">
                <div>
                  <details>
                    <summary>指纹 <code>{grant.id.slice(0, 12)}</code></summary>
                    <code class="gpt-grant-full-id">{grant.id}</code>
                  </details>
                  <time dateTime={time} class="muted">{fmtTime(time, true)}</time>
                </div>
                <button type="button" class="small danger" disabled={busy}
                  onClick={() => run((signal) => api.revokeGPTPlugin(recordId, grant.id, signal), "已撤销该实例的授权。")}>
                  撤销授权
                </button>
              </li>;
            })}
          </ul>}
      <div class="actions">
        <button type="button" onClick={onClose}>关闭</button>
      </div>
    </Modal>
  );
}
