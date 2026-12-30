/** @jsxImportSource preact */
import { desktop, listen, openLocal, setOrigin, siteKey, type DesktopStatus } from "./desktop";
import { openSyncCenter, setNavigation, type Navigate } from "./navigation";
import { preserveKeyEditor, setKeyLeaveGuard } from "./leave";
import { clearTotpKeys } from "./totp";
import { Fragment, render, type ComponentChildren, type JSX } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, ApiError, errMsg, fmtTime, setCsrf, setUnauthorizedHandler, type BusinessSettings, type ChangeEvent, type DraftSummary, type Field, type Group, type OutlookMailboxBatchTarget, type ProfitStats, type RecordItem, type User } from "./api";
import { AccountPage, BusinessPage, ExportDialog, FieldsPage, ForcePasswordChange, GroupsPage, Login, StatusPage, UsersPage } from "./components/pages";
import { InitialSync } from "./components/InitialSync";
import { localReminderDay, useKeyFieldsAndReminders } from "./reminders";
import { KEY_REMINDER_DAYS, API_PROFIT_ROLE, API_SETTLED_ROLE, BUYER_ROLE, compareGroupNames, DELETED_GROUP, displayUsername, EXPIRY_DATE_ROLE, fieldValueClass, fmtProfit, fmtShares, fmtValue, isBillingRole, isSensitiveField, isSold, loginStatusLabel, PURCHASE_DATE_ROLE, recordGroupChoices, recordGroupName, recordProfits, profitClass, SALE_DATE_ROLE, SALE_ROLE, SETTLED_ROLE, splitTotals, SUBSCRIPTION_ROLE } from "./biz";
import { useGroupMenu } from "./components/GroupMenu";
import { RecordPanel } from "./components/RecordPanel";
import { BatchLocalInstances, type LocalBatch } from "./components/BatchLocalInstances";
import { QuickPick } from "./components/QuickPick";
import { useOpenAntRecords } from "./antRuntime";
import { isPluginEmail } from "./components/GPTPluginGrants";
import { RecordSortButton, RecordTable, type TableColumn } from "./components/RecordTable";
import { RefreshGroupInfo } from "./components/RefreshGroupInfo";
import { BatchImportDialog } from "./components/BatchImport";
import { BatchExportDialog, type BatchExportTarget } from "./components/BatchExport";
import { DraftsDialog } from "./components/Drafts";
import { OutlookMailboxesPage } from "./components/OutlookMailboxes";
import { copyText, renderUsername, toast, Toaster } from "./components/ui";
import "./style.css";

type View = "records" | "groups" | "fields" | "business" | "users" | "account" | "status" | "outlook-mailboxes";
type GroupSel = number | "all" | "deleted";

const PAGE = 50;
const MAX_PAGE = 200;

const RECORD_FLAGS = {
  logged_in: { label: "已登录", testId: "record-logged-in", save: api.setRecordLoggedIn },
  refunded: { label: "已退款", testId: "record-refunded", save: api.setRecordRefunded },
  schedulable: { label: "调度", testId: "record-schedulable", save: api.setRecordSchedulable },
};
type RecordFlag = keyof typeof RECORD_FLAGS;

const ANT_LIST_ACTIONS = [
  { key: "ant", label: "Ant", title: "创建并打开 Ant 实例" },
  { key: "refund", label: "退款", title: "在本机的 GPT 登录实例中登录此账号" },
] as const;

const RESOURCE_ROLES = [SUBSCRIPTION_ROLE, "intelligence", "quota", "reset_cards", "points", "official_key"];
const KEY_STATUS_ROLES = ["key_refreshed", "key_refreshed_amount"];
const TRANSACTION_ROLES = [
  EXPIRY_DATE_ROLE,
  "purchase_channel", "purchase_seller", "purchase_region", "cost", BUYER_ROLE, PURCHASE_DATE_ROLE,
  "sale_channel", "sale_buyer", SALE_ROLE, SALE_DATE_ROLE,
];
const FINANCE_ROLES = [SETTLED_ROLE, API_PROFIT_ROLE, API_SETTLED_ROLE];
const ORDERED_ROLES = new Set([...RESOURCE_ROLES, ...KEY_STATUS_ROLES, ...TRANSACTION_ROLES, ...FINANCE_ROLES]);
const FIELD_WIDTHS: Record<string, number> = {
  subscription: 86, intelligence: 76, quota: 68, reset_cards: 76, points: 68,
  official_key: 78, key_refreshed: 114, settled: 126, api_settled: 140,
};

interface RecordColumn extends TableColumn {
  cell: (record: RecordItem, profits: ReturnType<typeof recordProfits>) => JSX.Element;
}

function availableSort(key: string, fields: Field[]): boolean {
  if (["logged_in", "refunded", "username", "login_status", "schedulable", "has_api_key", "group", "created_by", "created_at", "updated_at", "account_profit", "profit"].includes(key)) return true;
  return fields.some((f) => key === `field:${f.id}` && !f.archived && !f.hidden && !isBillingRole(f.role) && f.type !== "secret" && f.type !== "textarea");
}

const compactPerson = (f: Field) => f.role === BUYER_ROLE || ["买家", "卖家"].includes(f.name.trim());
const fieldVal = (r: RecordItem, f: Field) => {
  const value = fmtValue(f, r.fields[f.id]);
  return value && isSensitiveField(f) ? "••••••••" : value;
};

function fieldColumn(f: Field): RecordColumn {
  let label = f.name;
  if (f.role === "intelligence" && label === "智商情况") label = "智商";
  if (f.role === "key_refreshed" && label === "key是否已刷") label = "官key是否已刷";
  return {
    key: `field:${f.id}`, label, width: FIELD_WIDTHS[f.role] ?? (compactPerson(f) ? 90 : f.type === "text" ? 130 : 112),
    cell: (r) => {
      const value = fieldVal(r, f);
      const valueClass = fieldValueClass(f, r.fields[f.id]);
      if (f.role === SUBSCRIPTION_ROLE && f.type === "select") {
        return <td title={value}><span class={valueClass}>{value}</span></td>;
      }
      const date = f.type === "date";
      return <td class={valueClass} title={value}
        data-testid={date ? `row-date-${f.id}` : undefined}>{value || (date ? "—" : "")}</td>;
    },
  };
}

interface Session {
  user: User;
  csrf: string;
  ant_enabled: boolean;
}

const statusLabels: Record<DesktopStatus["state"], string> = {
  signed_out: "未登录", locked: "已锁定", auth: "验证已失效", online: "已连接", offline: "离线",
  paused: "同步已暂停", recovery: "待确认恢复", syncing: "同步中", error: "同步异常",
};

function SyncStatus({ status }: { status: DesktopStatus | null }) {
  const state = status?.state;
  const pending = status?.pending ?? 0;
  const conflicts = status?.conflicts ?? 0;
  const downloads = status?.downloads ?? 0;
  const synced = state === "online" && !status?.initializing && !pending && !conflicts && !downloads && status?.last;
  return (
    <button type="button" class="sync-state" data-testid="sync-status" data-state={conflicts ? "conflict" : state}
      onClick={() => openSyncCenter()} title={status?.last ? "最近同步 " + fmtTime(status.last, true) + " · 查看同步中心" : "查看同步中心"}>
      {synced ? "已同步" : state ? statusLabels[state] : "正在连接"}
      {pending > 0 && " · 待上传 " + pending}
      {!status?.initializing && downloads > 0 && " · 本批变更 " + downloads}
      {conflicts > 0 && " · 冲突 " + conflicts}
    </button>
  );
}

// The same navigation scrolls with Ant's native tools. Keep Preact out of
// React's DOM tree except the dedicated, always empty mount point.
function KeyNavigation({ children }: { children: ComponentChildren }) {
  useLayoutEffect(() => {
    const root = document.getElementById("key-navigation");
    if (root) render(children, root);
  }, [children]);
  useLayoutEffect(() => {
    const root = document.getElementById("key-navigation");
    return () => { if (root) render(null, root); };
  }, []);
  return null;
}

function vaultOpen(status: DesktopStatus) {
  return !["locked", "auth", "signed_out"].includes(status.state);
}

function App({ navigate }: { navigate: Navigate }) {
  const [me, setMe] = useState<User | null>(null);
  const [antEnabled, setAntEnabled] = useState(false);
  const [status, setStatus] = useState<DesktopStatus | null>(null);
  const [startupError, setStartupError] = useState("");
  const current = useRef<DesktopStatus | null>(null);
  const mounted = useRef(false);
  const signedOut = useRef(false);
  const clearSession = useCallback(() => {
    setMe(null);
    setCsrf("");
    clearTotpKeys();
  }, []);
  const logout = useCallback(() => {
    // The logout reply can beat the signed_out event. Invalidate the open
    // snapshot before clearing me so it cannot start a session restore.
    signedOut.current = true;
    const prev = current.current;
    if (prev && vaultOpen(prev)) {
      current.current = {
        ...prev, state: "signed_out", username: "", initializing: false, imported: 0,
        error: "", last: "", pending: 0, downloads: 0, conflicts: 0,
      };
      setStatus(current.current);
    }
    clearSession();
  }, [clearSession]);
  const login = (s: Session) => {
    signedOut.current = false;
    setStartupError("");
    setCsrf(s.csrf, s.user.id);
    setAntEnabled(s.ant_enabled);
    setMe(s.user);
  };
  const updateStatus = (next: DesktopStatus) => {
    const prev = current.current;
    const switched = prev && (prev.site !== next.site || (prev.username && next.username && prev.username !== next.username));
    // A queued pre-logout progress event cannot establish a new session.
    if (!switched && signedOut.current && vaultOpen(next)) return;
    if (switched || prev && ((vaultOpen(prev) && !vaultOpen(next)) || (next.state === "auth" && prev.state !== "auth"))) {
      signedOut.current = !switched;
      clearSession();
    }
    current.current = next;
    setOrigin(next.site);
    setStatus(next);
  };
  const refreshStatus = async () => {
    const previous = current.current;
    const next = await desktop().KeyDesktopStatus();
    if (!mounted.current) return null;
    // A status event delivered during this call supersedes its snapshot.
    if (current.current === previous) updateStatus(next);
    return current.current;
  };
  const checkStatus = (unlock = false) => {
    void refreshStatus().then((next) => {
      if (unlock && next?.state === "locked") openSyncCenter();
    }).catch((err) => { if (mounted.current) setStartupError(errMsg(err)); });
  };
  const reload = () => {
    setStartupError("");
    setMe(null);
    setStatus(null);
    checkStatus(true);
  };

  useEffect(() => {
    mounted.current = true;
    setUnauthorizedHandler(logout);
    const off = listen<DesktopStatus>("key:status", updateStatus);
    const offLock = listen("key:locking", () => { void preserveKeyEditor(); });
    checkStatus();
    return () => {
      mounted.current = false;
      off?.();
      offLock?.();
      setUnauthorizedHandler(() => {});
      clearTotpKeys();
      setCsrf("");
    };
  }, []);

  // A previous page can finish signing in after this one has mounted. Restore
  // its session on the transition to an open vault, not on every sync page.
  const open = status && vaultOpen(status);
  const restore = open && !me;
  useEffect(() => {
    if (!restore || signedOut.current) return;
    let active = true;
    void api.session().then((s) => {
      if (active && !signedOut.current) login(s);
    }).catch((err) => {
      if (active && !(err instanceof ApiError && err.status === 401) && err?.name !== "AbortError") setStartupError(errMsg(err));
    });
    return () => { active = false; };
  }, [restore, status?.site, status?.username]);

  if (me && open && !me.must_change_password && !status.initializing) {
    return <Shell key={me.id} status={status} antEnabled={antEnabled} me={me} setMe={setMe} onLogout={logout} />;
  }
  return (
    <div class="app">
      <header class="topbar">
        <span class="brand">账号列表</span>
        <span class="spacer" />
        <SyncStatus status={status} />
        <button class="small" onClick={() => navigate("/settings")}>站点设置</button>
      </header>
      <div class="session-page">
        {startupError && <div class="err" role="alert">{startupError} <button onClick={reload}>重试</button></div>}
        {status?.state === "auth" && status.error && <div class="err" role="alert">{status.error}</div>}
        {status?.state === "locked" ? (
            <section class="login" data-testid="key-locked">
              <h1>KeyPouch 已锁定</h1>
              <button class="primary" onClick={() => openSyncCenter()}>前往同步中心解锁</button>
            </section>
          ) : me?.must_change_password ? (
            <ForcePasswordChange me={me} onDone={reload} onLogout={logout} />
          ) : open && status.initializing ? (
            <InitialSync status={status} refresh={refreshStatus} onLogout={logout} />
          ) : !status || open || me ? (
            !startupError && <p class="muted">正在读取本地账号…</p>
          ) : (
            <Login site={status.site} onLogin={(s) => {
              login(s);
              checkStatus(true);
            }} />
          )}
      </div>
      <Toaster />
    </div>
  );
}

function Shell(props: { status: DesktopStatus | null; antEnabled: boolean; me: User; setMe: (u: User) => void; onLogout: () => void }) {
  const { me } = props;
  const [view, setViewState] = useState<View>("records");
  const [loadedGroups, setGroups] = useState<Group[]>([]);
  const groups = useMemo(() => [...loadedGroups].sort((a, b) => compareGroupNames(a.name, b.name) || a.id - b.id), [loadedGroups]);
  const groupChoices = useMemo(() => recordGroupChoices(groups), [groups]);
  const [rev, setRev] = useState({ records: 0, groups: 0, fields: 0, users: 0, business: 0 });
  const [reminderDay, setReminderDay] = useState(() => localReminderDay());
  const { fields, fieldsLoaded, reminders, reminderError } = useKeyFieldsAndReminders(rev, reminderDay, MAX_PAGE);
  useEffect(() => {
    const timer = setInterval(() => setReminderDay(localReminderDay()), 60000);
    return () => clearInterval(timer);
  }, []);
  const [sel, setSel] = useState<GroupSel>("all");
  const showDeleted = sel === "deleted";
  const selectedGroup = typeof sel === "number" ? groups.find((g) => g.id === sel) : undefined;
  // The display order doesn't change where a new record goes by default.
  const defaultGroup = typeof sel === "number" ? sel : loadedGroups[0]?.id ?? 0;
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [filterDraft, setFilterDraft] = useState<Record<string, string>>({});
  const [creator, setCreator] = useState("");
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const searchAllAccounts = sel === "all" && qDebounced.trim() !== "";
  const searchTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(searchTimer.current), []);
  const updateSearch = (text: string) => {
    window.clearTimeout(searchTimer.current);
    setQ(text);
    if (text) searchTimer.current = window.setTimeout(() => setQDebounced(text), 200);
    else setQDebounced("");
  };
  const clearSearchAndFilters = () => {
    updateSearch("");
    setFilterDraft({});
    if (Object.keys(filters).length) setFilters({});
    setSel("all");
    setCreator("");
  };
  const [sort, setSort] = useState("updated_at");
  const [order, setOrder] = useState<"desc" | "asc">("desc");
  const querySort = availableSort(sort, fields) ? sort : "updated_at";
  const queryOrder = querySort === sort ? order : "desc";
  useEffect(() => {
    if (querySort !== sort) {
      setSort(querySort);
      setOrder("desc");
    }
  }, [querySort, sort]);
  const sortBy = (key: string) => {
    if (sort === key) setOrder(order === "asc" ? "desc" : "asc");
    else {
      setSort(key);
      setOrder("asc");
    }
  };
  const [items, setItems] = useState<RecordItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpenState] = useState<number | null | undefined>(() => {
    if (!props.antEnabled) return undefined;
    const id = Number(sessionStorage.getItem(siteKey(`keymemo-ant-record-${me.id}`)));
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }); // undefined = closed, null = new
  useEffect(() => {
    const key = siteKey(`keymemo-ant-record-${me.id}`);
    if (view !== "records" || String(open) !== sessionStorage.getItem(key)) sessionStorage.removeItem(key);
  }, [view, open, me.id]);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [antBatch, setAntBatch] = useState<LocalBatch | null>(null);
  const [restoreDraftId, setRestoreDraftId] = useState<string | null>(null);
  const savedRecordForPanel = useRef<RecordItem | null>(null);
  // The new panel has consumed the save result once its key changes.
  useLayoutEffect(() => { savedRecordForPanel.current = null; }, [open, restoreDraftId]);
  const leaveGuard = useRef<(() => Promise<boolean>) | null>(null);
  const canLeave = async () => (await leaveGuard.current?.()) !== false;
  const openRequest = useRef(0);
  const setOpen = async (record: Pick<RecordItem, "id" | "username"> | null | undefined) => {
    const request = ++openRequest.current;
    const next = record == null ? record : record.id;
    if (next !== open) {
      if (leaveGuard.current && !(await canLeave())) return;
      if (request !== openRequest.current) return;
      setRestoreDraftId(null);
      setOpenState(next);
    }
    if (record) {
      setViewState("records");
      // Copy on each deliberate click, including a repeat click on the open record.
      if (record.username.trim()) void copyText(record.username, "用户名", () => request === openRequest.current);
    }
  };
  const restoreDraft = async (draft: DraftSummary) => {
    if (!(await canLeave())) return;
    setViewState("records");
    setSel("all");
    setRestoreDraftId(draft.id);
    setOpenState(draft.record_id);
    setDraftsOpen(false);
  };
  const [batchImport, setBatchImport] = useState<Group | null>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const closeBatchImport = () => {
    setBatchImport(null);
    importButton.current?.focus({ preventScroll: true });
  };
  const [batchExport, setBatchExport] = useState<BatchExportTarget | null>(null);
  const [exporting, setExporting] = useState(false);
  // Several changes can arrive before one render. Filter before batching so
  // another record or a schema update cannot displace the open record's event.
  const openRecord = useRef(open);
  openRecord.current = open;
  const [recordChange, setRecordChange] = useState<ChangeEvent | null>(null);
  const [userRevision, setUserRevision] = useState(0);
  const notifyRecord = useCallback((ev: ChangeEvent) => {
    if (openRecord.current != null && (ev.id === 0 || ev.id === openRecord.current)) setRecordChange(ev);
  }, []);
  const [batchRevision, setBatchRevision] = useState(0);
  const [outlookRevision, setOutlookRevision] = useState(0);
  const reloadAfterBatch = useCallback(() => {
    setRev((r) => ({ ...r, records: r.records + 1 }));
    notifyRecord({ kind: "record", action: "sub2api_batch", id: 0 });
  }, [notifyRecord]);
  const listReq = useRef(0);
  const loadedTarget = useRef(PAGE);

  const groupMenu = useGroupMenu(groups, () => setRev((r) => ({ ...r, groups: r.groups + 1 })));

  // ---- data loading ----
  useEffect(() => {
    let current = true;
    api.groups().then((gs) => {
      if (!current) return;
      setGroups(gs);
      // Only clear vanished IDs. Navigating here would also close an open editor.
      setSel((id) => typeof id === "number" && !gs.some((g) => g.id === id) ? "all" : id);
      setMoveTo((id) => Number(id) > 0 && !gs.some((g) => g.id === Number(id)) ? "" : id);
    }).catch((e) => {
      if (!current) return;
      setError(errMsg(e));
      toast("分组刷新失败：" + errMsg(e));
    });
    return () => { current = false; };
  }, [rev.groups, rev.records]);

  const fetchPage = async (offset: number, pickCount?: number) => {
    const id = ++listReq.current;
    if (offset > 0) loadedTarget.current = Math.max(loadedTarget.current, offset + PAGE);
    setLoading(true);
    try {
      const params = {
        group: typeof sel === "number" ? sel : undefined,
        deleted: showDeleted ? 1 : undefined,
        include_deleted: searchAllAccounts ? 1 : undefined,
        ...filters,
        created_by: creator || undefined,
        q: qDebounced.trim() || undefined,
        sort: querySort,
        order: queryOrder,
      };
      const wanted = offset === 0 ? Math.max(loadedTarget.current, pickCount ?? 0) : PAGE;
      const r = await api.records({ ...params, offset, limit: Math.min(MAX_PAGE, wanted) });
      // Refresh every loaded page; the server caps each response at 200 records.
      while (offset === 0 && r.items.length < Math.min(wanted, r.total)) {
        if (id !== listReq.current) return;
        const next = await api.records({ ...params, offset: r.items.length, limit: Math.min(MAX_PAGE, wanted - r.items.length) });
        r.total = next.total;
        if (!next.items.length) break;
        r.items.push(...next.items);
      }
      if (id !== listReq.current) return;
      if (pickCount !== undefined) {
        loadedTarget.current = Math.max(loadedTarget.current, r.items.length);
        setPicked(new Set(r.items.slice(0, pickCount).map((record) => record.id)));
      }
      setTotal(r.total);
      setItems(offset === 0 ? r.items : (prev) => [...prev, ...r.items]);
      setError("");
    } catch (e) {
      if (id === listReq.current) setError(errMsg(e));
    } finally {
      if (id === listReq.current) setLoading(false);
    }
  };

  // Profit total over everything matching the current filter (not just loaded pages).
  const [summary, setSummary] = useState<ProfitStats | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [business, setBusiness] = useState<BusinessSettings>({ partners: [], roles: [] });
  const [refreshing, setRefreshing] = useState(new Set<number>());
  const refreshingIDs = useRef(new Set<number>());
  const [pendingFlags, setPendingFlags] = useState(new Map<number, { field: RecordFlag; value: boolean }>());
  const updateRecordFlag = async (record: RecordItem, field: RecordFlag, value: boolean) => {
    const known = field !== "schedulable" || record.schedulable_known;
    if (pendingFlags.has(record.id) || (known && record[field] === value)) return;
    setPendingFlags((current) => new Map(current).set(record.id, { field, value }));
    try {
      const saved = await RECORD_FLAGS[field].save(record.id, record.version, value);
      if (field === "schedulable") {
        if (saved.schedulable_known) toast(saved.schedulable ? "mofa 调度已开启" : "mofa 调度已关闭");
        else toast("MOFA 调度状态未知，未切换。请检查账号授权和启用状态。", 5500);
      }
      setItems((current) => current.map((item) => item.id === saved.id && item.version <= saved.version ? saved : item));
      notifyRecord({ kind: "record", action: "update", id: record.id, by: me.username });
    } catch (e) {
      toast(errMsg(e), 5500);
    } finally {
      setPendingFlags((current) => {
        const next = new Map(current);
        next.delete(record.id);
        return next;
      });
      setRev((r) => ({ ...r, records: r.records + 1 }));
    }
  };
  const recordFlagSelect = (record: RecordItem, field: Exclude<RecordFlag, "schedulable">) => {
    const pending = pendingFlags.get(record.id);
    const value = pending?.field === field ? pending.value : record[field];
    const { label, testId } = RECORD_FLAGS[field];
    return <select class="record-flag-select" data-flag-highlight={value ? field : undefined}
      aria-label={label} data-testid={testId} value={value ? "true" : "false"}
      disabled={!!pending} onClick={(e) => e.stopPropagation()}
      onChange={(e) => updateRecordFlag(record, field, e.currentTarget.value === "true")}>
      <option value="false">否</option><option value="true">是</option>
    </select>;
  };
  const schedulingSwitch = (record: RecordItem) => {
    const pending = pendingFlags.get(record.id);
    const busy = pending?.field === "schedulable";
    const valid = isPluginEmail(record.username.trim());
    const known = record.schedulable_known;
    const enabled = known && record.schedulable;
    const state = known ? (enabled ? "开启" : "关闭") : "未知";
    const hint = !valid ? "需要填写有效的账号邮箱才能切换调度"
      : !known ? "调度状态未知。点击尝试开启，或用「更新信息」读取 MOFA 状态"
      : `联网调整 MOFA 调度，点击${enabled ? "关闭" : "开启"}。更新信息可读取最新状态`;
    return <span class="scheduling-control">
      <button type="button" role={known ? "switch" : undefined} class="scheduling-switch" data-testid={RECORD_FLAGS.schedulable.testId}
        aria-label={known ? "调度" : "调度未知"} aria-description={hint} title={hint}
        aria-checked={known ? enabled : undefined} aria-busy={busy}
        disabled={!valid || !!pending || refreshing.has(record.id)} onClick={(e) => {
          e.stopPropagation();
          void updateRecordFlag(record, "schedulable", !enabled);
        }}>
        <span aria-hidden="true" class="scheduling-track" />
      </button>
      <span data-testid="scheduling-state">{busy ? "设置中" : state}</span>
    </span>;
  };
  const showAnt = !showDeleted;
  const [opening, setOpening] = useState(new Set<number>());
  const launchLocal = async (id: number) => {
    if (opening.has(id)) return;
    setOpening((prev) => new Set(prev).add(id));
    try {
      await openLocal(id);
      toast("实例已打开");
    } catch (e) {
      toast(errMsg(e), 5500);
    } finally {
      setOpening((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }
  };
  const [refundStarting, setRefundStarting] = useState<number | null>(null);
  const [refundProgress, setRefundProgress] = useState<{ id: number; needsOpen: boolean } | null>(null);
  const launchRefund = async (id: number) => {
    if (refundStarting !== null) return;
    setRefundStarting(id);
    try {
      const needsOpen = await desktop().KeyDesktopRefund(id);
      setRefundProgress({ id, needsOpen });
      toast(needsOpen ? "等待打开退款实例，点击账号旁的「打开退款实例」继续" : "已在后台启动 GPT 登录");
    } catch (e) {
      toast(`未能在本机启动 GPT 登录：${errMsg(e)}`, 5500);
    } finally {
      setRefundStarting(null);
    }
  };
  const showRefundProgress = async (id: number) => {
    if (refundStarting !== null) return;
    setRefundStarting(id);
    try {
      await desktop().KeyDesktopRefundProgress(id);
      setRefundProgress(current => current?.id === id ? { id, needsOpen: false } : current);
    } catch (error) {
      setRefundProgress(current => current?.id === id && !current.needsOpen ? null : current);
      toast(errMsg(error), 5500);
    } finally {
      setRefundStarting(null);
    }
  };
  const openAntRecords = useOpenAntRecords(showAnt && view === "records" && (items.length > 0 || open != null));
  const antButton = (record: RecordItem, action: (typeof ANT_LIST_ACTIONS)[number]) => {
    const refund = action.key === "refund";
    if (refund && !isPluginEmail(record.username.trim())) return null;
    const instanceOpen = !refund && openAntRecords.has(record.id);
    const starting = refund ? refundStarting === record.id : opening.has(record.id);
    return <Fragment key={action.key}><button type="button" class={instanceOpen ? "small ant-instance-open" : "small"} data-testid={`record-${action.key}`}
      title={instanceOpen ? `Ant 实例已打开，点击${action.title}` : action.title} aria-description={instanceOpen ? "当前设备上的 Ant 实例已打开" : undefined}
      disabled={!!record.deleted_at || opening.has(record.id) || (refund && refundStarting !== null)} onClick={(e) => {
        e.stopPropagation();
        if (refund) void launchRefund(record.id);
        else void launchLocal(record.id);
      }}>{starting ? "启动中" : refund ? action.label : instanceOpen ? "运行中" : "打开"}</button>
      {refund && refundProgress?.id === record.id && <button type="button" class="small" data-testid="record-refund-progress"
        disabled={!!record.deleted_at || refundStarting !== null}
        title={refundProgress.needsOpen ? "打开退款实例并继续此账号的 GPT 登录" : "打开此账号的 GPT 登录进度"} onClick={(event) => {
          event.stopPropagation();
          if (event.isTrusted) void showRefundProgress(record.id);
        }}>{refundProgress.needsOpen ? "打开退款实例" : "查看进度"}</button>}
    </Fragment>;
  };
  const refreshRecordInfo = async (record: RecordItem) => {
    if (refreshingIDs.current.has(record.id)) return;
    refreshingIDs.current.add(record.id);
    setRefreshing(new Set(refreshingIDs.current));
    const reload = () => {
      setRev((r) => ({ ...r, records: r.records + 1 }));
      notifyRecord({ kind: "record", action: "sub2api_sync", id: record.id, by: me.username });
    };
    try {
      const { updated, unavailable, unbound } = await api.refreshRecordInfo(record.id, record.version, Boolean(record.deleted_at));
      const labels = (roles: string[]) => roles.map((key) => key === "schedulable" ? "调度" :
        fields.find((f) => f.role === key)?.name ?? business.roles.find((r) => r.key === key)?.label ?? key).join("、");
      const messages = [updated.length ? `已更新${labels(updated)}` :
        unavailable.length || unbound.length ? "未改动记录" : "记录信息已是最新"];
      if (unavailable.length) messages.push(`已保留原值：${labels(unavailable)}`);
      if (unbound.length) messages.push(`未启用字段：${labels(unbound)}`);
      toast(messages.join("。"), 5500);
      if (updated.length) reload();
    } catch (e) {
      toast(errMsg(e), 5500);
      if (e instanceof ApiError && ["conflict", "not_found"].includes(e.code)) reload();
    } finally {
      refreshingIDs.current.delete(record.id);
      setRefreshing(new Set(refreshingIDs.current));
    }
  };
  const refreshButton = (record: RecordItem) => (
    <button type="button" class="small refresh-info" data-testid="refresh-record-info"
      title="需联网。从 mofa 读取此账号的信息和调度状态" disabled={refreshing.has(record.id) || pendingFlags.has(record.id)}
      onClick={(e) => { e.stopPropagation(); void refreshRecordInfo(record); }}>
      {refreshing.has(record.id) ? "更新中…" : "更新信息"}
    </button>
  );
  const partners = business.partners.map((u) => u.username);
  useEffect(() => { api.business().then(setBusiness).catch((e) => setError(errMsg(e))); }, [rev.business, rev.users]);
  useEffect(() => {
    api
      .users()
      .then(setUsers)
      .catch(() => {});
  }, [rev.users]);
  const profitReq = useRef(0);
  useEffect(() => {
    const id = ++profitReq.current;
    api
      .recordsProfit({
        group: typeof sel === "number" ? sel : undefined,
        deleted: showDeleted ? 1 : undefined,
        ...filters,
        created_by: creator || undefined,
        q: qDebounced.trim() || undefined,
        buyer: fields.find((f) => f.role === BUYER_ROLE && f.type === "text" && !f.archived)?.id,
      })
      .then((r) => id === profitReq.current && setSummary(r))
      .catch(() => id === profitReq.current && setSummary(null));
  }, [sel, creator, filters, qDebounced, rev.records, fields]);

  // Clear the shared bulk selection whenever the list's query changes.
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const pickFirst = (count: number) => {
    const target = Math.min(count, total);
    if (target > items.length) {
      void fetchPage(0, target);
    } else {
      setPicked(new Set(items.slice(0, target).map((record) => record.id)));
    }
  };
  const [moveTo, setMoveTo] = useState("");
  const [usingMailboxes, setUsingMailboxes] = useState(false);
  const pickedRecords = items.filter((record) => picked.has(record.id));
  const pickedIds = pickedRecords.map((record) => record.id);
  const pickedDeleted = pickedRecords.some((record) => Boolean(record.deleted_at));
  const mixedPickedStatuses = pickedDeleted && pickedRecords.some((record) => !record.deleted_at);
  const useOutlookMailboxes = async (target: OutlookMailboxBatchTarget) => {
    if (usingMailboxes) return;
    setUsingMailboxes(true);
    try {
      const { assigned, already_used, shortage } = await api.useOutlookMailboxes(target);
      if (assigned > 0) {
        setOutlookRevision((n) => n + 1);
        setRev((r) => ({ ...r, records: r.records + 1 }));
        notifyRecord({ kind: "record", action: "outlook_mailbox", id: 0, by: me.username });
      }
      const messages = [`本次领用 ${assigned} 个 OL 邮箱`];
      if (already_used) messages.push(`跳过 ${already_used} 条已领用记录`);
      if (shortage) messages.push(`库存不足，${shortage} 条记录待领用`);
      toast(assigned + already_used + shortage ? messages.join(" · ") : "本组没有记录", 5500);
    } catch (e) {
      toast(errMsg(e), 5500);
    } finally {
      setUsingMailboxes(false);
    }
  };
  useEffect(() => setMoveTo(""), [sel, pickedDeleted, mixedPickedStatuses]);
  const togglePick = (id: number) =>
    setPicked((p) => {
      const n = new Set(p);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const unpickRecord = (id: number) => setPicked((prev) => {
    if (!prev.has(id)) return prev;
    const next = new Set(prev);
    next.delete(id);
    return next;
  });
  const moveRecords = async () => {
    if (mixedPickedStatuses) return;
    const toDeleted = moveTo === "deleted";
    if (toDeleted && !confirm(`将选中的 ${pickedIds.length} 条记录移入「${DELETED_GROUP}」？`)) return;
    const groupId = toDeleted || moveTo === "original" ? undefined : Number(moveTo);
    try {
      const r = await api.moveRecords(pickedIds, groupId, toDeleted ? true : pickedDeleted ? false : undefined);
      toast(`已移动 ${r.moved.length} 条`);
      setPicked(new Set());
      setMoveTo("");
      setRev((r) => ({ ...r, records: r.records + 1 }));
    } catch (e) {
      toast(errMsg(e));
    }
  };

  // Reset to the first page when the query changes.
  useEffect(() => {
    setItems([]);
    setPicked(new Set());
    loadedTarget.current = PAGE;
    listReq.current++;
  }, [sel, creator, filters, qDebounced, querySort, queryOrder]);
  useEffect(() => {
    fetchPage(0);
  }, [sel, creator, filters, qDebounced, querySort, queryOrder, rev.records, rev.fields, rev.groups]);

  // The native worker delivers only committed changes, including reconnect batches.
  useEffect(() => listen<ChangeEvent>("key:change", (ev) => {
    if (ev.kind === "record_info_batch") {
      setBatchRevision((n) => n + 1);
      return;
    }
    if (ev.kind === "outlook_mailbox" || ev.action === "outlook_mailbox" || ev.id === 0) {
      setOutlookRevision((n) => n + 1);
      if (ev.kind === "outlook_mailbox") return;
    }
    if (ev.kind === "record") notifyRecord(ev);
    if (ev.kind === "user" && (ev.id === 0 || ev.id === me.id)) setUserRevision((n) => n + 1);
    if (ev.kind === "record" && ev.action === "api_test") return;
    if (ev.kind === "record" && (ev.action === "delete" || ev.action === "restore")) unpickRecord(ev.id);
    setRev((r) => {
      if (ev.id === 0) return { records: r.records + 1, groups: r.groups + 1, fields: r.fields + 1, users: r.users + 1, business: r.business + 1 };
      const key = (ev.kind === "business" ? "business" : ev.kind + "s") as keyof typeof r;
      return key in r ? { ...r, [key]: r[key] + 1 } : r;
    });
  }), [me.id, notifyRecord]);

  useEffect(() => {
    if (!userRevision) return;
    let active = true;
    api.session().then((s) => { if (active) props.setMe(s.user); }).catch(() => {});
    return () => { active = false; };
  }, [userRevision]);

  const go = async (v: View, group?: GroupSel) => {
    const request = ++openRequest.current;
    if (!(await canLeave()) || request !== openRequest.current) return;
    if (group !== undefined) setSel(group);
    setRestoreDraftId(null);
    setViewState(v);
    setOpenState(undefined);
  };

  const pickGroup = (g: GroupSel) => go("records", g);

  const visibleFields = fields.filter((f) => !f.archived && !f.hidden && f.type !== "secret" && !isBillingRole(f.role));
  const subscriptionField = visibleFields.find((f) => f.role === SUBSCRIPTION_ROLE && f.type === "select");
  const settledField = visibleFields.find((f) => f.role === SETTLED_ROLE && f.type === "select");
  const apiProfitField = visibleFields.find((f) => f.role === API_PROFIT_ROLE && f.type === "number");
  const apiSettledField = visibleFields.find((f) => f.role === API_SETTLED_ROLE && f.type === "select");
  const financeFields = [settledField, apiProfitField, apiSettledField].filter((f) => f !== undefined);
  const totalLive = groups.reduce((n, g) => n + g.count, 0);
  const allPicked = items.length > 0 && pickedIds.length === items.length;
  const apiPresence = (hasKey: boolean) => <span class={hasKey ? "ok" : "muted"}>{hasKey ? "有" : "无"}</span>;
  const dateRoles = [PURCHASE_DATE_ROLE, EXPIRY_DATE_ROLE, SALE_DATE_ROLE];
  const dateRank = (role: string) => dateRoles.includes(role) ? dateRoles.indexOf(role) : dateRoles.length;
  const dateFields = visibleFields.filter((f) => f.type === "date").sort((a, b) => dateRank(a.role) - dateRank(b.role));
  const tableFields = visibleFields.filter((f) => f.type !== "textarea");
  const fieldsByRole = new Map(tableFields.filter((f) => f.role).map((f) => [f.role, f]));
  const roleColumns = (roles: string[]) => roles.flatMap((role) => {
    const f = fieldsByRole.get(role);
    return f ? [fieldColumn(f)] : [];
  });
  const cardProfits = (r: RecordItem) => {
    const { account, total } = recordProfits(fields, r.fields);
    const status = (f: Field) => <span>{f.name}：<span class={fieldValueClass(f, r.fields[f.id])}>{fieldVal(r, f)}</span></span>;
    return <>
      <div class="meta">账号盈利：<span class={profitClass(account)}>{fmtProfit(account) || "—"}</span>{settledField && <> · {status(settledField)}</>}</div>
      {(apiProfitField || apiSettledField) && <div class="meta">
        {apiProfitField && `${apiProfitField.name}：${fieldVal(r, apiProfitField)}`}
        {apiProfitField && apiSettledField && " · "}{apiSettledField && status(apiSettledField)}
      </div>}
      {total !== null && <div class={"meta " + profitClass(total)}>总盈利：{fmtProfit(total)}</div>}
    </>;
  };
  const columns: RecordColumn[] = [
    { key: "logged_in", label: "已登录", width: 114, minWidth: 106, cell: (r) => (
      <td><div class="record-login-controls pick">
        <input type="checkbox" data-testid="pick-row" aria-label="选择此记录"
          checked={picked.has(r.id)} onClick={(e) => e.stopPropagation()} onChange={() => togglePick(r.id)} />
        {recordFlagSelect(r, "logged_in")}
      </div></td>
    ) },
    { key: "refunded", label: "已退款", width: 86, minWidth: 76, cell: (r) => <td>{recordFlagSelect(r, "refunded")}</td> },
    ...(showAnt ? ANT_LIST_ACTIONS.map((action) => ({
      key: action.key, label: action.label, width: 68, minWidth: 64, sortable: false,
      cell: (r: RecordItem) => <td>{antButton(r, action)}</td>,
    })) : []),
    { key: "username", label: "用户名", width: 170, cell: (r) => (
      <td data-testid="row-username" title={displayUsername(r)} class={r.prefix ? "prefixed-username" : undefined}>
        {searchAllAccounts && r.deleted_at && <small class="muted" data-testid="row-deleted">{DELETED_GROUP} · </small>}
        {renderUsername(r) || <span class="muted">（空）</span>}
      </td>
    ) },
    { key: "login_status", label: "能否登录", width: 88, cell: (r) => {
      const label = loginStatusLabel(r.login_status);
      return <td title={label}><span data-testid="row-login-status" data-login-status={r.login_status}>{label}</span></td>;
    } },
    { key: "schedulable", label: "调度", width: 104, minWidth: 100, cell: (r) => <td>{schedulingSwitch(r)}</td> },
    ...roleColumns(RESOURCE_ROLES),
    { key: "has_api_key", label: "有无 API", width: 94, cell: (r) => (
      <td data-testid="row-has-api">{apiPresence(r.has_api_key)}</td>
    ) },
    ...roleColumns(KEY_STATUS_ROLES),
    { key: "group", label: "分组", width: 100, cell: (r) => {
      const name = recordGroupName(r, groups);
      return <td data-testid="row-group" title={name}>{name}</td>;
    } },
    ...roleColumns(TRANSACTION_ROLES),
    { key: "account_profit", label: "账号盈利", width: 104, cell: (_, { account }) => (
      <td class={profitClass(account)} data-testid="row-account-profit">{fmtProfit(account) || "—"}</td>
    ) },
    ...roleColumns(FINANCE_ROLES),
    { key: "profit", label: "总盈利", width: 104, cell: (_, { total }) => (
      <td class={profitClass(total)} data-testid="row-profit">{fmtProfit(total) || "—"}</td>
    ) },
    ...tableFields.filter((f) => !ORDERED_ROLES.has(f.role)).map(fieldColumn),
    { key: "created_by", label: "记录人", width: 98, cell: (r) => (
      <td data-testid="row-recorder" title={r.created_by}>{r.created_by || "—"}</td>
    ) },
    { key: "created_at", label: "创建时间", width: 144, cell: (r) => {
      const time = fmtTime(r.created_at);
      return <td data-testid="row-created-at" title={time}><time dateTime={r.created_at}>{time}</time></td>;
    } },
    { key: "updated_at", label: "最后修改", width: 184, cell: (r) => {
      const text = `${r.updated_by || "系统"} · ${fmtTime(r.updated_at)}`;
      return <td class="muted" title={text}>{text}</td>;
    } },
  ];
  const sorting = { sort: querySort, order: queryOrder, onSort: sortBy };

  return (
    <div class="app">
      {Boolean(reminderError || reminders.length) && <section class="key-reminders" data-testid="key-reminders" aria-label="刷官key提醒">
        <strong>刷官key · {reminders.length}</strong>
        <div class="key-reminders-scroll" tabIndex={0} aria-label={`${KEY_REMINDER_DAYS} 天内到期账号，可横向滚动`}>
          {reminderError && <span role="alert">{reminderError}，稍后自动重试</span>}
          {reminders.map(({ record, date }) => (
            <button key={record.id} onClick={() => setOpen(record)}>{renderUsername(record)} · {date} 到期</button>
          ))}
        </div>
      </section>}
      <header class="topbar">
        <span class="brand">{view === "records" ? selectedGroup?.name ?? (showDeleted ? DELETED_GROUP : "全部账号") : "KeyPouch"}</span>
        <input
          class="search" aria-label="搜索账号"
          data-testid="search"
          type="search"
          placeholder={showDeleted ? `搜索「${DELETED_GROUP}」中的记录…` : "搜索用户名、分组、字段…"}
          value={q}
          onInput={(e) => {
            updateSearch(e.currentTarget.value);
            if (view !== "records") void go("records");
          }}
        />
        <button type="button" class="small" data-testid="clear-search" title="清空搜索词" onClick={() => updateSearch("")}>清空</button>
        <span class="spacer" />
        <SyncStatus status={props.status} />
        <button class="small" data-testid="open-export" onClick={() => setExporting(true)}>
          导出 CSV
        </button>
        <button class="user-name link" data-testid="current-user" title="我的账号" onClick={() => go("account")}>
          {me.username}
        </button>
        <button
          class="small"
          data-testid="logout"
          onClick={async () => {
            if (!(await canLeave())) return;
            try {
              await api.logout();
              props.onLogout();
            } catch (e) { toast(errMsg(e)); }
          }}
        >
          退出
        </button>
      </header>

      <KeyNavigation>
        <div class="sidebar" data-testid="sidebar">
        <h4>账号分组</h4>
        <button type="button" class={"item" + (view === "records" && sel === "all" ? " active" : "")}
          data-testid="group-all" {...groupMenu.trigger({ id: "all", name: "全部账号" })} onClick={() => pickGroup("all")}>
          <span>全部账号</span>
          <span class="muted">{totalLive}</span>
        </button>
        {groupChoices.map((g) => (
          <button type="button" key={g.id} class={"item" + (view === "records" && sel === g.id ? " active" : "")}
            data-testid={g.id === "deleted" ? "group-deleted" : "group-item"} data-group={g.name}
            {...groupMenu.trigger(g)} onClick={() => pickGroup(g.id)}>
            <span>{g.name}</span>
            <span class="muted" data-testid="group-count">
              {g.count}
            </span>
          </button>
        ))}
        <h4>业务管理</h4>
        {(
          [
            ["groups", "分组管理"],
            ["outlook-mailboxes", "OL 邮箱库"],
            ["fields", "字段设置"],
            ["business", "业务设置"],
            ["users", "账号管理"],
            ["account", "我的账号"],
            ["status", "系统状态"],
          ] as [View, string][]
        ).map(([v, label]) => (
          <button type="button" class={"item" + (view === v ? " active" : "")} data-testid={`nav-${v}`} onClick={() => go(v)}>
            {label}
          </button>
        ))}
        </div>
      </KeyNavigation>


      <main class="main">
        {view === "records" && (
          <>
            <div class="list" data-testid="record-list">
              <details class="record-filters">
                <summary>筛选{Object.values(filters).filter(Boolean).length ? ` · ${Object.values(filters).filter(Boolean).length} 项条件` : ""}</summary>
                <form class="filter-controls" onSubmit={(e) => { e.preventDefault(); setFilters({ ...filterDraft }); }}>
                  <label>分组<select aria-label="筛选分组" value={String(sel)} onChange={(e) => pickGroup(e.currentTarget.value === "all" ? "all" : e.currentTarget.value === "deleted" ? "deleted" : Number(e.currentTarget.value))}>
                    <option value="all">全部分组</option>
                    {groupChoices.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                  </select></label>
                  <label>订阅类型<select aria-label="订阅类型" value={filterDraft.subscription || ""} onChange={(e) => setFilterDraft({ ...filterDraft, subscription: e.currentTarget.value })}>
                    <option value="">全部订阅</option>{(fields.find((f) => f.role === "subscription" && !f.archived)?.options || []).map((v) => <option key={v} value={v}>{v}</option>)}
                  </select></label>
                  {[["expiry_from", "到期开始", "date"], ["expiry_to", "到期结束", "date"], ["cards_min", "最少重置卡数", "number"], ["cards_max", "最多重置卡数", "number"], ["purchase_region", "购买区", "text"]].map(([key, label, type]) => (
                    <label key={key}>{label}<input aria-label={label} type={type} min={type === "number" ? "0" : undefined} step={type === "number" ? "1" : undefined} value={filterDraft[key] || ""} onInput={(e) => setFilterDraft({ ...filterDraft, [key]: e.currentTarget.value })} /></label>
                  ))}
                  <label>key是否已刷<select aria-label="key是否已刷筛选" value={filterDraft.key_refreshed || ""} onChange={(e) => setFilterDraft({ ...filterDraft, key_refreshed: e.currentTarget.value })}>
                    <option value="">全部</option><option value="否">否</option><option value="是">是</option>
                  </select></label>
                  <button type="submit" class="primary">应用筛选</button>
                  <button type="button" onClick={clearSearchAndFilters}>清空筛选</button>
                </form>
              </details>
              <div class="list-head">
                <button class="primary" data-testid="new-record" disabled={groups.length === 0 || !fieldsLoaded} onClick={() => setOpen(null)}>
                  新建记录
                </button>
                <QuickPick userId={me.id} disabled={!items.length || loading || q !== qDebounced} onPick={pickFirst} />
                {selectedGroup && <button ref={importButton} type="button" data-testid="open-batch-import"
                  disabled={!fieldsLoaded} onClick={() => setBatchImport(selectedGroup)}>批量导入</button>}
                {sel !== "all" && pickedIds.length === 0 && <button type="button" data-testid="group-outlook-mailboxes"
                  title="为整个分组领用 OL 邮箱，包含搜索和筛选之外的记录" disabled={usingMailboxes}
                  onClick={() => useOutlookMailboxes(sel === "deleted" ? { deleted_group: true } : { group_id: sel })}>
                  {usingMailboxes ? "领用中…" : "本组使用 OL 邮箱"}
                </button>}
                <button data-testid="open-drafts" onClick={async () => { if (await canLeave()) setDraftsOpen(true); }}>草稿</button>
                {sel !== "all" && <RefreshGroupInfo key={`${me.id}:${sel}`} group={sel} userId={me.id} revision={batchRevision} onChanged={reloadAfterBatch} />}
                <span class="muted summary" data-testid="record-total">
                  共 {total} 条
                  {summary && summary.count > 0 && (
                    <>
                      {" "}· 计入盈利 {summary.count} 条 · 总盈利 <span class={profitClass(summary.sum)} data-testid="profit-total">{fmtProfit(summary.sum)}</span>
                      <span data-testid="profit-breakdown">（账号 {fmtProfit(summary.account_sum)} · API {fmtProfit(summary.api_sum)}）</span>
                      {(() => {
                        const t = splitTotals(summary.by_buyer, partners, summary.by_buyer_shares);
                        const parts = [t.shares.length ? fmtShares(t.shares) : "", t.unsplit ? `未分成 ${fmtProfit(t.unsplit)}` : ""].filter(Boolean);
                        return parts.length ? <span data-testid="profit-split">（{parts.join(" · ")}）</span> : null;
                      })()}
                    </>
                  )}
                </span>
                <span class="spacer" />
                <select
                  aria-label="按记录人筛选"
                  data-testid="filter-recorder"
                  value={creator}
                  onChange={(e) => {
                    setCreator((e.currentTarget as HTMLSelectElement).value);
                    setOpen(undefined);
                  }}
                >
                  <option value="">全部记录人</option>
                  {users.map((u) => (
                    <option value={String(u.id)}>记录人：{u.username}{u.disabled ? "（已停用）" : ""}</option>
                  ))}
                </select>
              </div>
              <div class="mobile-sort" role="group" aria-label="排序方式">
                <span class="muted">排序</span>
                {columns.map((column) => <RecordSortButton key={column.key} column={column} {...sorting} mobile />)}
              </div>
              {pickedIds.length > 0 && (
                <div class="bulk" data-testid="bulk-bar">
                  {mixedPickedStatuses ? <span role="status">批量操作请选择同一状态的记录</span> : <>
                    {showAnt && !pickedDeleted && (
                      <button type="button" class="small" data-testid="bulk-ant-open"
                        title="并行打开所选账号的实例，没有实例时自动创建"
                        disabled={!!antBatch || pickedIds.some((id) => opening.has(id))}
                        onClick={() => {
                          const names = new Map(pickedRecords.map(({ id, username }) => [id, username]));
                          setAntBatch({ records: Array.from(names, ([id, username]) => ({ id, username })) });
                        }}>
                        批量打开实例
                      </button>
                    )}
                    <button type="button" class="primary small" data-testid="bulk-export"
                      onClick={() => setBatchExport({ ids: pickedIds, deleted: pickedDeleted, format: "fields" })}>导出信息</button>
                    <button type="button" class="small" data-testid="bulk-export-credentials"
                      onClick={() => setBatchExport({ ids: pickedIds, deleted: pickedDeleted, format: "credentials" })}>批量导出帐密</button>
                    <button type="button" class="small" data-testid="bulk-outlook-mailboxes" disabled={usingMailboxes}
                      onClick={() => useOutlookMailboxes({ ids: pickedIds, deleted: pickedDeleted })}>
                      {usingMailboxes ? "领用中…" : "已选记录使用 OL 邮箱"}
                    </button>
                    <span>已选 {pickedIds.length} 条，移动到</span>
                    <select data-testid="bulk-group" value={moveTo} onChange={(e) => setMoveTo((e.currentTarget as HTMLSelectElement).value)}>
                      <option value="">选择分组</option>
                      {pickedDeleted && <option value="original">各自的恢复分组</option>}
                      {groupChoices.filter((g) => g.id !== "deleted" || !pickedDeleted).map((g) => (
                        <option key={g.id} value={String(g.id)}>{g.name}</option>
                      ))}
                    </select>
                    <button class="primary small" data-testid="bulk-move" disabled={!moveTo} onClick={moveRecords}>
                      移动
                    </button>
                  </>}
                  <button class="link" onClick={() => setPicked(new Set())}>
                    取消选择
                  </button>
                </div>
              )}
              {error && <div class="err" style="padding:0 14px">{error}</div>}
              <RecordTable columns={columns} userId={me.id} {...sorting} selectAll={(
                <input class="record-pick-all" type="checkbox" data-testid="pick-all" title="全选已加载的记录"
                  checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(items.map((r) => r.id)))} />
              )}>
                {items.map((r) => {
                  const profits = recordProfits(fields, r.fields);
                  return (
                    <tr key={r.id} class={"rec" + (isSold(fields, r.fields) ? " sold" : "") + (open === r.id ? " selected" : "")}
                      data-testid="record-row" tabIndex={0} aria-selected={open === r.id} data-username={r.username}
                      onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === "Enter") void setOpen(r); }}
                      onClick={() => setOpen(r)}>
                      {columns.map((column) => <Fragment key={column.key}>{column.cell(r, profits)}</Fragment>)}
                    </tr>
                  );
                })}
              </RecordTable>
              <div class="cards">
                {items.map((r) => (
                  <div key={r.id} class={"card" + (isSold(fields, r.fields) ? " sold" : "")} data-testid="record-card" data-username={r.username} onClick={() => setOpen(r)}>
                    <div class="title">
                      <span class="pick" onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" data-testid="pick-card" aria-label="选择此记录" checked={picked.has(r.id)} onChange={() => togglePick(r.id)} />
                      </span>
                      <span class={r.prefix ? "prefixed-username" : "username-short"} title={displayUsername(r)}>{renderUsername(r) || "（空）"}</span>
                      {refreshButton(r)}
                    </div>
                    <div class="meta">
                      {subscriptionField && fieldVal(r, subscriptionField) && <>
                        {subscriptionField.name}：<span class={fieldValueClass(subscriptionField, r.fields[subscriptionField.id])}>
                          {fieldVal(r, subscriptionField)}
                        </span>{" · "}
                      </>}
                      {recordGroupName(r, groups)}
                      {" · "}<span data-testid="card-has-api">API：{apiPresence(r.has_api_key)}</span>
                      {" · "}<label class="card-record-flag" onClick={(e) => e.stopPropagation()}>已登录 {recordFlagSelect(r, "logged_in")}</label>
                      {" · "}<label class="card-record-flag" onClick={(e) => e.stopPropagation()}>已退款 {recordFlagSelect(r, "refunded")}</label>
                      {showAnt && <>{" · "}<span class="card-ant-actions">{ANT_LIST_ACTIONS.map((action) => antButton(r, action))}</span></>}
                      {" · "}<span data-testid="card-login-status">
                        能否登录：<span data-login-status={r.login_status}>{loginStatusLabel(r.login_status)}</span>
                      </span>
                      {" · "}<span class="card-record-flag">调度 {schedulingSwitch(r)}</span>
                      {visibleFields
                        .filter((f) => !financeFields.includes(f) && f.type !== "date" && fieldVal(r, f))
                        .filter((f, index) => f !== subscriptionField && (index < 3 || f.role === "intelligence"))
                        .map((f) => <span class={"card-field-short" + (compactPerson(f) ? " card-person-short" : "")} title={`${f.name}：${fieldVal(r, f)}`}>
                          {" · "}{f.name}：<span class={fieldValueClass(f, r.fields[f.id])}>{fieldVal(r, f)}</span>
                        </span>)}
                    </div>
                    {cardProfits(r)}
                    <div class="meta" data-testid="card-recorder">记录人：{r.created_by || "—"}</div>
                    {dateFields.filter((f) => fieldVal(r, f)).map((f) => <div class="meta" key={f.id}>{f.name}：{fieldVal(r, f)}</div>)}
                    <div class="meta" data-testid="card-created-at">创建时间：<time dateTime={r.created_at}>{fmtTime(r.created_at)}</time></div>
                    <div class="meta">
                      {r.updated_by || "系统"} · {fmtTime(r.updated_at)}
                    </div>
                  </div>
                ))}
              </div>
              {!loading && items.length === 0 && <div class="load-more muted">没有记录</div>}
              {items.length < total && (
                <div class="load-more">
                  <button data-testid="load-more" disabled={loading} onClick={() => fetchPage(items.length)}>
                    {loading ? "加载中…" : `加载更多（还有 ${total - items.length} 条）`}
                  </button>
                </div>
              )}
            </div>
            {open !== undefined && fieldsLoaded && (
              <RecordPanel
                key={`${open === null ? "new" : open}:${restoreDraftId ?? ""}`}
                id={open}
                initialRecord={savedRecordForPanel.current?.id === open ? savedRecordForPanel.current : undefined}
                antUserId={props.antEnabled ? me.id : undefined}
                instanceRunning={open != null && openAntRecords.has(open)}
                opening={open != null && opening.has(open)}
                onOpenLocal={launchLocal}
                me={me.username}
                initialDraftId={restoreDraftId}
                registerLeaveGuard={(guard) => { leaveGuard.current = guard; setKeyLeaveGuard(guard); }}
                groups={groups}
                fields={fields}
                refreshButton={refreshButton}
                partners={partners}
                defaultGroup={defaultGroup}
                deletedByDefault={showDeleted}
                lastEvent={recordChange}
                onClose={() => setOpen(undefined)}
                onTrashChange={(id) => {
                  unpickRecord(id);
                  setOpenState((current) => current === id ? undefined : current);
                  setRev((x) => ({ ...x, records: x.records + 1 }));
                }}
                onSaved={(r) => {
                  if (open !== r.id || restoreDraftId) savedRecordForPanel.current = r;
                  setRestoreDraftId(null);
                  setOpenState(r.id);
                  setRev((x) => ({ ...x, records: x.records + 1 }));
                }}
              />
            )}
          </>
        )}
        {view === "groups" && <GroupsPage groups={groups} />}
        {view === "outlook-mailboxes" && <OutlookMailboxesPage revision={outlookRevision} />}
        {view === "fields" && <FieldsPage rev={rev.fields} roles={business.roles} />}
        {view === "business" && <BusinessPage settings={business} users={users} onSaved={setBusiness} />}
        {view === "users" && <UsersPage me={me} rev={rev.users} />}
        {view === "account" && <AccountPage me={me} onChanged={() => api.session().then((s) => props.setMe(s.user))} />}
        {view === "status" && <StatusPage />}
      </main>
      {groupMenu.popup}
      {antBatch && <BatchLocalInstances {...antBatch} onClose={() => setAntBatch(null)} />}
      {batchImport && <BatchImportDialog group={batchImport} fields={fields} me={me.username} onClose={closeBatchImport}
        onImported={(count, skipped) => {
          closeBatchImport();
          if (count) setRev((r) => ({ ...r, records: r.records + 1 }));
          toast(`已导入 ${count} 条记录${skipped ? `，跳过 ${skipped} 条重复记录` : ""}`);
        }} />}
      {batchExport && <BatchExportDialog {...batchExport} fields={fields} groups={groups} onClose={() => setBatchExport(null)} />}
      {exporting && <ExportDialog deleted={showDeleted} onClose={() => setExporting(false)} />}
      {draftsOpen && <DraftsDialog onClose={() => setDraftsOpen(false)} onRestore={restoreDraft} />}
      <Toaster />
    </div>
  );
}

export function mountKey(root: HTMLElement, navigate: Navigate) {
  setNavigation(navigate);
  render(<App navigate={navigate} />, root);
  return () => {
    render(null, root);
    setKeyLeaveGuard(null);
    setNavigation();
  };
}
