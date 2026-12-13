/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, errMsg, fmtTime, type GPTPluginGrants } from "../api";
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

async function shortFingerprint(code: string) {
  const data = atob(code.slice(5).replace(/-/g, "+").replace(/_/g, "/"));
  const key = Uint8Array.from(data, (char) => char.charCodeAt(0));
  const digest = await crypto.subtle.digest("SHA-256", key);
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 12);
}

export function GPTPluginAccess({ recordId, email }: RecordAccount) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!isPluginEmail(email)) return null;
  return <>
    <button ref={button} type="button" data-testid="gpt-plugin-access" onClick={() => setOpen(true)}>
      授权 GPT 插件
    </button>
    {open && <GrantDialog recordId={recordId} email={email} onClose={() => {
      setOpen(false);
      button.current?.focus({ preventScroll: true });
    }} />}
  </>;
}

function GrantDialog({ recordId, email, onClose }: RecordAccount & { onClose: () => void }) {
  const [grants, setGrants] = useState<GPTPluginGrants | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<{ code: string; fingerprint: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const trimmed = code.trim();
  const valid = /^KPG1\.B[A-P][A-Za-z0-9_-]{85}$/.test(trimmed);

  useEffect(() => {
    if (!valid || !globalThis.crypto?.subtle) return;
    let active = true;
    void shortFingerprint(trimmed).then((fingerprint) => {
      if (active) setPreview({ code: trimmed, fingerprint });
    }).catch(() => {});
    return () => { active = false; };
  }, [trimmed, valid]);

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
      if (!request.signal.aborted) {
        setError(e instanceof ApiError && e.code === "plugin_key_in_use"
          ? "此授权码已有绑定。请在原记录撤销授权，或在目标实例生成新的授权码。"
          : errMsg(e));
      }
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
    <Modal title="授权 GPT 插件" testid="gpt-plugin-dialog" onClose={onClose}>
      <p class="muted">管理 GPT 插件授权需要联网。</p>
      <p class="gpt-grant-scope">
        授权后，目标 Ant 实例的「登录 GPT」插件可使用 <bdi>{email}</bdi> 的密码和当前动态验证码登录 ChatGPT。你可以在此撤销授权。
      </p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (valid) void run(async (signal) => {
          const result = await api.authorizeGPTPlugin(recordId, trimmed, signal);
          if (!signal.aborted) setCode("");
          return result;
        }, preview?.code === trimmed
          ? `已授权给指纹为 ${preview.fingerprint} 的实例。` : "已授权。可以回到对应的 Ant 实例登录。");
      }}>
        <label for="gpt-grant-code">实例授权码</label>
        <p id="gpt-grant-help" class="gpt-grant-help muted">从目标 Ant 实例的「登录 GPT」插件复制授权码，粘贴到这里。</p>
        <input id="gpt-grant-code" data-testid="gpt-grant-code" aria-describedby="gpt-grant-help"
          dir="ltr" autoComplete="off" autoCapitalize="none" spellcheck={false} autoFocus
          value={code} disabled={busy && grants !== null} onInput={(e) => {
            setCode(e.currentTarget.value);
            setError("");
            setNotice("");
          }} />
        {trimmed && !valid && <p class="err">请粘贴以 KPG1. 开头的完整实例授权码。</p>}
        {preview?.code === trimmed && <p class="gpt-grant-help">请与目标实例核对指纹 <code>{preview.fingerprint}</code></p>}
        <div class="actions">
          <button type="submit" class="primary" disabled={!valid || busy}>确认授权</button>
        </div>
      </form>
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
