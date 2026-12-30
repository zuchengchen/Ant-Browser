/** @jsxImportSource preact */
import type { JSX } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, type Group } from "../api";
import { Modal, toast } from "./ui";

type Target = { id: number | "all" | "deleted"; name: string };
type Anchor = { target: Target; button: HTMLButtonElement; x: number };
type Action = "create" | "rename" | "delete";
const titles = { create: "新建分组", rename: "重命名分组", delete: "删除分组" };
const success = { create: "分组已创建", rename: "分组已重命名", delete: "分组已删除" };
const staleMessage = "分组已更名或删除，请重新选择。";

// Keep the context target separate from the current list filter.
export function useGroupMenu(groups: Group[], refresh: () => void) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [editor, setEditor] = useState<{ target: Target; action: Action; button: HTMLButtonElement } | null>(null);
  const dismiss = useCallback(() => setAnchor(null), []);
  const trigger = (target: Target) => ({
    "aria-haspopup": "menu" as const,
    "aria-expanded": anchor?.target.id === target.id,
    onContextMenu(e: JSX.TargetedMouseEvent<HTMLButtonElement>) {
      e.preventDefault();
      setAnchor({ target, button: e.currentTarget, x: e.clientX });
    },
    onKeyDown(e: JSX.TargetedKeyboardEvent<HTMLButtonElement>) {
      if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      setAnchor({ target, button: e.currentTarget, x: rect.left + 8 });
    },
  });
  const popup = anchor ? (
    <Menu anchor={anchor} dismiss={dismiss} choose={(action) => {
      dismiss();
      anchor.button.focus({ preventScroll: true });
      setEditor({ target: anchor.target, action, button: anchor.button });
    }} />
  ) : editor ? (
    <GroupDialog action={editor.action} target={editor.target} groups={groups} refresh={refresh} close={() => {
      setEditor(null);
      editor.button.focus({ preventScroll: true });
    }} />
  ) : null;
  return { trigger, popup };
}

function Menu({ anchor, dismiss, choose }: { anchor: Anchor; dismiss: () => void; choose: (action: Action) => void }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = menu.current!;
    const { width, height } = node.getBoundingClientRect();
    const row = anchor.button.getBoundingClientRect();
    const below = row.bottom + 3;
    const above = row.top - height - 3;
    const top = below + height <= window.innerHeight - 8 || above < 8 ? below : above;
    node.style.left = Math.max(8, Math.min(anchor.x + 2, window.innerWidth - width - 8)) + "px";
    node.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + "px";
    node.querySelector("button")?.focus({ preventScroll: true });

    const outside = (e: Event) => { if (!node.contains(e.target as Node)) dismiss(); };
    const onScroll = (e: Event) => {
      // Scrolling the row into view can queue a scroll event before the menu opens.
      if (e.target instanceof Element && e.target.contains(anchor.button)) {
        const current = anchor.button.getBoundingClientRect();
        if (current.top === row.top && current.left === row.left) return;
      }
      outside(e);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [anchor, dismiss]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.stopPropagation();
      if (e.key === "Escape") e.preventDefault();
      dismiss();
      anchor.button.focus({ preventScroll: true });
      return;
    }
    const items = Array.from(menu.current!.querySelectorAll("button"));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    items[(next + items.length) % items.length].focus();
  };

  return (
    <div ref={menu} role="menu" aria-label={anchor.target.name + "的分组操作"} data-testid="group-menu"
      class="group-menu" onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}>
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose("create")}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM12 10v7m-3.5-3.5h7" /></svg>
        新建分组
      </button>
      {typeof anchor.target.id === "number" && <>
        <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose("rename")}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1Zm10-10 4 4" /></svg>
          重命名
        </button>
        <div role="separator" />
        <button type="button" class="danger" role="menuitem" tabIndex={-1} onClick={() => choose("delete")}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-13M10 10v7m4-7v7" /></svg>
          删除分组
        </button>
      </>}
    </div>
  );
}

function GroupDialog({ action, target, groups, refresh, close }: {
  action: Action; target: Target; groups: Group[]; refresh: () => void; close: () => void;
}) {
  const deleting = action === "delete";
  const [name, setName] = useState(action === "rename" ? target.name : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const group = groups.find((g) => g.id === target.id);
  const stale = action !== "create" && group?.name !== target.name;
  const nonempty = deleting && !!group?.count;
  const invalid = !deleting && (!name.trim() || (action === "rename" && name.trim() === target.name));
  const cancel = () => { if (!pending.current) close(); };

  useLayoutEffect(() => {
    const input = form.current!.querySelector("input");
    if (input) {
      input.focus();
      input.select();
    } else form.current!.querySelector("button")?.focus();
  }, []);

  const save = async () => {
    if (pending.current || invalid || stale || nonempty) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (action === "create") {
        await api.createGroup(name.trim());
      } else {
        // Live updates may lag behind another session. Recheck the confirmation
        // against the current group, never against its name or position alone.
        const latest = (await api.groups()).find((g) => g.id === target.id);
        if (!form.current) return;
        if (!latest || latest.name !== target.name) {
          setError(staleMessage);
          refresh();
          return;
        }
        if (deleting) await api.deleteGroup(latest.id);
        else await api.updateGroup(latest.id, { name: name.trim() });
      }
      if (!form.current) return;
      refresh();
      close();
      toast(success[action]);
    } catch (e) {
      if (!form.current) return;
      setError(e instanceof ApiError ? e.message : "分组操作失败，请检查连接后重试。");
      if (e instanceof ApiError && (e.code === "not_found" || e.code === "group_not_empty")) refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal title={titles[action]} testid="group-action-dialog" onClose={cancel}>
      <form class="group-action" ref={form} onSubmit={(e) => { e.preventDefault(); void save(); }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            if (!e.isComposing) cancel();
            return;
          }
          if (e.key !== "Tab") return;
          const items = e.currentTarget.querySelectorAll<HTMLElement>("input, button:enabled");
          const first = items[0], last = items[items.length - 1];
          if (e.target === (e.shiftKey ? first : last)) {
            e.preventDefault();
            e.stopPropagation();
            (e.shiftKey ? last : first)?.focus();
          }
        }}>
        {deleting ? <>
          <p>确定删除分组「<strong>{target.name}</strong>」吗？</p>
          {!!group?.deleted_count && <p class="muted">回收站中的 {group.deleted_count} 条记录会保留，恢复时将进入其他分组。</p>}
        </> : <>
          <label for="group-action-name">分组名称</label>
          <input id="group-action-name" data-testid="group-action-name" value={name} readOnly={busy}
            placeholder="输入分组名称" onInput={(e) => { setName(e.currentTarget.value); setError(""); }} />
        </>}
        {!busy && (stale || nonempty || error) && <div role="alert" class="err">
          {stale ? staleMessage : nonempty ? "分组中还有未删除的账号，请先移走。" : error}
        </div>}
        <div class="actions">
          <button type="button" disabled={busy} onClick={cancel}>取消</button>
          <button type="submit" disabled={busy || invalid || stale || nonempty} class={deleting ? "danger" : "primary"}>
            {busy ? "处理中…" : deleting ? "删除分组" : action === "create" ? "新建分组" : "保存"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
