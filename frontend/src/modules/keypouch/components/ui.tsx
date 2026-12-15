/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, type RecordItem } from "../api";
import { displayUsername, SETTLED_PREFIX } from "../biz";
import { isFullDate } from "../recordForm";
import { totpCode } from "../totp";

export function renderUsername(record: Pick<RecordItem, "prefix" | "username">): ComponentChildren {
  const name = displayUsername(record);
  if (!record.prefix?.includes(SETTLED_PREFIX)) return name;

  const parts = record.prefix.split(SETTLED_PREFIX);
  return <>
    {parts.map((part, i) => <>{i > 0 && <mark class="settled-prefix">{SETTLED_PREFIX}</mark>}{part}</>)}
    {name.slice(record.prefix.length)}
  </>;
}

export function AppVersion() {
  const [version, setVersion] = useState("");
  useEffect(() => {
    api.version().then((r) => setVersion(r.version)).catch(() => {});
  }, []);
  return version ? <small class="app-version" data-testid="app-version" title={`Ant Browser 版本 ${version}`}>v{version}</small> : null;
}

// ---- toast ----

let showToast: (msg: string, duration: number) => void = () => {};

export function toast(msg: string, duration = 2200) {
  showToast(msg, duration);
}

export function Toaster() {
  const [msg, setMsg] = useState("");
  useEffect(() => {
    let timer = 0;
    showToast = (m, duration) => {
      setMsg(m);
      clearTimeout(timer);
      timer = window.setTimeout(() => setMsg(""), duration);
    };
    return () => clearTimeout(timer);
  }, []);
  return msg ? (
    <div class="toast" role="status" data-testid="toast">
      {msg}
    </div>
  ) : null;
}

export async function copyText(text: string, what = "内容", isCurrent = () => true) {
  if (!isCurrent()) return;
  try {
    await navigator.clipboard.writeText(text);
    if (isCurrent()) toast(`已复制${what}`);
  } catch {
    if (!isCurrent()) return;
    // Clipboard API needs a secure context; fall back to a hidden textarea.
    const focused = document.activeElement;
    const input = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused : null;
    const selection = input && input.selectionStart !== null && input.selectionEnd !== null
      ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection ?? "none" }
      : null;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    let ok = false;
    try {
      ta.select();
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    } finally {
      ta.remove();
      if (focused instanceof HTMLElement && focused.isConnected) {
        focused.focus({ preventScroll: true });
        if (input && selection) input.setSelectionRange(selection.start, selection.end, selection.direction);
      }
    }
    toast(ok ? `已复制${what}` : "复制失败，请手动复制");
  }
}

// ---- modal ----

export function Modal(props: { title: string; onClose: () => void; children: ComponentChildren; testid?: string }) {
  const modal = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const root = modal.current;
    if (!root?.contains(previous)) root?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    }
    if (e.key !== "Tab") return;
    const focusable = modal.current?.querySelectorAll<HTMLElement>(
      'button:enabled, input:enabled, select:enabled, textarea:enabled, a[href], [tabindex="0"]',
    );
    e.preventDefault();
    if (!focusable?.length) return;
    const index = Array.from(focusable).indexOf(document.activeElement as HTMLElement);
    const next = index === -1 ? (e.shiftKey ? focusable.length - 1 : 0) : (index + (e.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
    focusable[next].focus();
  };
  return (
    <div class="modal-bg" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div ref={modal} class="modal" tabIndex={-1} onKeyDown={onKey} role="dialog" aria-modal="true" aria-label={props.title} data-testid={props.testid}>
        <h3>{props.title}</h3>
        {props.children}
      </div>
    </div>
  );
}

// ---- secret value ----

export function SecretValue(props: { value: string; what: string; testid?: string; href?: string; copyId?: string; children?: ComponentChildren }) {
  const [shown, setShown] = useState(false);
  if (!props.value && !props.children) return <span class="muted">（空）</span>;
  return (
    <div class="secret-row">
      <span class="value" data-testid={props.testid}>
        {!props.value ? <span class="muted">—</span> : !shown ? "••••••••" : props.href
          ? <a href={props.href} target="_blank" rel="noreferrer">{props.value}</a>
          : props.value}
      </span>
      <button type="button" class="small" disabled={!props.value} data-testid={props.testid && props.testid + "-toggle"} onClick={() => setShown(!shown)}>
        {shown ? "隐藏" : "显示"}
      </button>
      <button type="button" class="small" data-testid={props.copyId} aria-label={"复制" + props.what} disabled={!props.value} onClick={() => copyText(props.value, props.what)}>
        复制
      </button>
      {props.children}
    </div>
  );
}

// ---- TOTP ----

export function TotpCode(props: { secret: string; visibility?: { shown: boolean; toggle: () => void } }) {
  const [code, setCode] = useState<string | null>("");
  const [localShown, setLocalShown] = useState(false);
  const { shown, toggle } = props.visibility ?? { shown: localShown, toggle: () => setLocalShown(!localShown) };
  const [ttl, setTtl] = useState(30);
  useEffect(() => {
    let alive = true;
    let lastStep = -1;
    const tick = async () => {
      const now = Date.now() / 1000;
      setTtl(30 - Math.floor(now % 30));
      const step = Math.floor(now / 30);
      if (step !== lastStep) {
        lastStep = step;
        const c = await totpCode(props.secret, now);
        if (alive) setCode(c);
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [props.secret]);
  if (code === null) return <span class="err">2FA 密钥格式无效</span>;
  return (
    <div class="totp">
      <span class="code" data-testid="totp-code">
        {shown ? code : "••••••"}
      </span>
      <button type="button" class="small" aria-pressed={shown} onClick={toggle}>{shown ? "隐藏" : "显示"}</button>
      <span class="ttl" data-testid="totp-ttl">
        {ttl}s
      </span>
      <button type="button" class="small" data-testid="totp-copy" onClick={() => code && copyText(code, "动态码")}>
        复制
      </button>
    </div>
  );
}

// ---- date ----

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * Date picked as year / month / day selects. The value is "YYYY-MM-DD", or a partial
 * "Y-M-D" with some parts empty (e.g. "2026-11-" before a day is chosen), or "".
 */
export function DateParts(props: { value: string; onChange: (v: string) => void; testid?: string; defaultOnPick?: () => string }) {
  const touched = useRef(false);
  const display = props.value || (!touched.current && props.defaultOnPick ? props.defaultOnPick().slice(0, 8) : "");
  const [y = "", m = "", d = ""] = display.split("-");
  const thisYear = new Date().getFullYear();
  const years: string[] = [];
  for (let i = thisYear - 5; i <= thisYear + 5; i++) years.push(String(i));
  if (y && !years.includes(y)) years.push(y);
  years.sort();
  const daysIn = (yy: string, mm: string) => (yy && mm ? new Date(Number(yy), Number(mm), 0).getDate() : 31);
  const set = (yy: string, mm: string, dd: string) => {
    touched.current = true;
    if (dd && Number(dd) > daysIn(yy, mm)) dd = pad2(daysIn(yy, mm)); // e.g. 31 -> 30 when switching month
    props.onChange(yy || mm || dd ? `${yy}-${mm}-${dd}` : "");
  };
  const beginPick = () => {
    if (touched.current || !props.defaultOnPick || isFullDate(props.value)) return;
    const [year, month, day] = props.defaultOnPick().split("-");
    const [savedYear, savedMonth, savedDay] = props.value.split("-");
    set(savedYear || year, savedMonth || month, savedDay || day);
  };
  const t = props.testid;
  const days: string[] = [];
  for (let i = 1; i <= daysIn(y, m); i++) days.push(pad2(i));
  const val = (e: Event) => (e.currentTarget as HTMLSelectElement).value;
  return (
    <div class="date-parts" data-testid={t}
      onPointerDown={(e) => { if (e.button === 0 && e.target instanceof HTMLSelectElement) beginPick(); }}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " " || (e.altKey && e.key === "ArrowDown")) beginPick(); }}>
      <select data-testid={t && t + "-year"} value={y} onChange={(e) => set(val(e), m, d)}>
        <option value="">年</option>
        {years.map((v) => (
          <option value={v}>{v}年</option>
        ))}
      </select>
      <select data-testid={t && t + "-month"} value={m} onChange={(e) => set(y, val(e), d)}>
        <option value="">月</option>
        {Array.from({ length: 12 }, (_, i) => pad2(i + 1)).map((v) => (
          <option value={v}>{Number(v)}月</option>
        ))}
      </select>
      <select data-testid={t && t + "-day"} value={d} onChange={(e) => set(y, m, val(e))}>
        <option value="">日</option>
        {days.map((v) => (
          <option value={v}>{Number(v)}日</option>
        ))}
      </select>
    </div>
  );
}
