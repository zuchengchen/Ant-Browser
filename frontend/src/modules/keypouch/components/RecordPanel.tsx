/** @jsxImportSource preact */
import { openSyncCenter } from "../navigation";
import { desktop, listen } from "../desktop";
import { AntBrowser } from "./AntBrowser";
import { GPTPluginAccess } from "./GPTPluginGrants";
import type { ComponentChildren, VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  api,
  ApiError,
  errMsg,
  fmtTime,
  LOGIN_STATUSES,
  type APITestResult,
  type ChangeEvent,
  type DraftSummary,
  type DuplicateEmailGroup,
  type Field,
  type Group,
  type HistoryEntry,
  type LoginStatus,
  type RecordItem,
  type RecordDraft,
} from "../api";
import { API_PROFIT_ROLE, API_SETTLED_ROLE, BILLING_CARD_EXPIRY_ROLE, BILLING_CARD_LAST4_ROLE, BILLING_CHARGED_ROLE, BILLING_DATE_ROLE, BILLING_INVOICE_ROLE, BILLING_POSTAL_CODE_ROLE, BUYER_ROLE, DEFAULT_SUBSCRIPTION, DELETED_GROUP, EMAIL_CODE_URL_ROLE, EXPIRY_DATE_ROLE, fieldLabel, fieldValueClass, fmtProfit, fmtShares, fmtValue, graceDeadline, hasGracePeriod, isBillingRole, isSensitiveField, isSettlementRole, isSold, loginStatusLabel, keyInfoText, NOTES_ROLE, OFFICIAL_API_KEY_ROLE, OUTLOOK_PASSWORD_ROLE, PAYMENT_CARD_NUMBER_ROLE, recordGroupChoices, recordGroupName, recordProfits, profitClass, PURCHASE_DATE_ROLE, RAW_INFO_ROLE, SALE_DATE_ROLE, saleInfoText, SETTLED_PREFIX, SETTLED_ROLE, SOLD_GROUP, split, SUBSCRIPTION_ROLE } from "../biz";
import { appendCredentialNotes, hasCredentialPrefix, parseCredentialImport } from "../credentialImport";
import { isFullDate, newRecordForm, today, toRecordInput, type RecordForm as Form } from "../recordForm";
import { base32Decode, newTOTPSecret, totpCode } from "../totp";
import { DraftBackup, type DraftBackupStatus } from "../drafts";
import { DraftRows } from "./Drafts";
import { copyText, DateParts, Modal, renderUsername, SecretValue, toast, TotpCode } from "./ui";

const SUBSCRIPTION_WARRANTY = "质保订阅，不质保封号和智商";
const ACCOUNT_TRADE_PROCESS = "交易流程：先给帐密和一次2fa验证码，登录账号检查和测试；没问题则转账，然后交付2fa种子。";

const apiTestLabels: Record<APITestResult["status"], string> = {
  available: "可用",
  invalid_key: "密钥无效",
  permission_denied: "测试请求没有访问权限",
  quota_exceeded: "额度不足",
  rate_limited: "请求受限，请稍后重试",
  network_error: "网络连接失败，请重试",
  provider_error: "服务响应异常，请重试",
};

type PendingCopy = { kind: "text"; text: string; label: string } | { kind: "totp"; secret: string; task?: Promise<void> };

function editorVisibility(visible: boolean) {
  return { showSecrets: visible, showTotp: visible, showCode: visible, showApi: visible, showCardNumber: visible, showOutlookPassword: visible };
}

function toForm(r: RecordItem, fieldDefs: Field[] = []): Form {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.fields)) fields[k] = String(v);
  const month = today().slice(0, 8);
  for (const f of fieldDefs) {
    if (!f.archived && f.type === "date" && f.role === EXPIRY_DATE_ROLE && !fields[String(f.id)]) {
      fields[String(f.id)] = month;
    }
  }
  return { group_id: r.group_id, prefix: r.prefix ?? "", username: r.username, password: r.password ?? "", totp_secret: r.totp_secret ?? "", fields };
}

function sameLoginCredentials(form: Form, other: Pick<RecordItem, "username" | "password" | "totp_secret">): boolean {
  return form.username.trim() === other.username.trim()
    && form.password === (other.password ?? "")
    && form.totp_secret.trim() === (other.totp_secret ?? "").trim();
}

function formLoginStatus(form: Form, record: RecordItem | null): LoginStatus {
  return form.manual_login_status ?? (record && sameLoginCredentials(form, record) ? record.login_status : "unverified");
}

// Unbiased random password from a symbol set that survives copy/paste and shell quoting.
const PASSWORD_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-+=";
function randomPassword(len = 20): string {
  const out: string[] = [];
  const limit = 256 - (256 % PASSWORD_CHARS.length);
  while (out.length < len) {
    for (const b of crypto.getRandomValues(new Uint8Array(len * 2))) {
      if (b < limit && out.length < len) out.push(PASSWORD_CHARS[b % PASSWORD_CHARS.length]);
    }
  }
  return out.join("");
}

// A configured role can be renamed, hidden or unbound. Lay out only the fields available in this panel.
const resourceRoles = ["quota", "reset_cards", "points", "official_key"];
const billingRoles = [
  [BILLING_DATE_ROLE, BILLING_INVOICE_ROLE], [BILLING_CARD_LAST4_ROLE, BILLING_CARD_EXPIRY_ROLE],
  [BILLING_CHARGED_ROLE, BILLING_POSTAL_CODE_ROLE],
];
const recordSections = [
  { title: "订阅与额度", rows: [[EXPIRY_DATE_ROLE], ["intelligence", "purchase_region"], [PAYMENT_CARD_NUMBER_ROLE], resourceRoles, [OFFICIAL_API_KEY_ROLE]] },
  { title: "收购与出售", rows: [
    ["purchase_channel", "purchase_seller"], ["cost", PURCHASE_DATE_ROLE, BUYER_ROLE],
    ["sale_channel", "sale_buyer"], ["sale", SALE_DATE_ROLE],
  ] },
  { title: "结算", showProfit: true, rows: [["key_refreshed", "key_refreshed_amount"], [SETTLED_ROLE], [API_PROFIT_ROLE, API_SETTLED_ROLE]] },
];

const billingPlaceholders: Record<string, string> = {
  [BILLING_INVOICE_ROLE]: "发票编号或链接",
  [BILLING_CARD_LAST4_ROLE]: "例如 0042",
  [BILLING_CARD_EXPIRY_ROLE]: "YYYY-MM 或 MM/YY",
  [BILLING_CHARGED_ROLE]: "例如：52900 INR",
};

function invoiceLink(value: string | number | undefined): string | undefined {
  try {
    const url = new URL(String(value ?? ""));
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch { /* A reference number is also valid invoice text. */ }
}

function additionalFieldRows(fields: Field[], editing: boolean): Field[][] {
  const rows: Field[][] = [];
  for (const f of fields) {
    const last = rows[rows.length - 1];
    if (editing && f.type === "number" && last?.[0].type === "number" && last.length < 4) {
      last.push(f);
    } else {
      rows.push([f]);
    }
  }
  return rows;
}

function RecordSection({ title, children }: { title: string; children: ComponentChildren }) {
  return <section class="record-section" aria-label={title}>
    <h4>{title}</h4>
    {children}
  </section>;
}

function fieldAccent(f: Field, value: string | number | undefined): string | undefined {
  if (f.role === SUBSCRIPTION_ROLE && f.type === "select" && value) return "plan";
  if (f.type === "select" && (f.role === "key_refreshed" || isSettlementRole(f.role))) {
    if (value === "是") return "complete";
    if (isSettlementRole(f.role) && (!value || value === "否")) return "pending";
  }
}

const ACTIONS: Record<string, string> = { create: "新建", update: "修改", delete: "删除", restore: "恢复", export: "导出", ant_sync: "同步 Ant Browser 账户信息", sub2api_sync: "从 sub2api 更新信息", outlook_mailbox: "领用 OL 邮箱" };

function duplicateEmailMessage(groups: DuplicateEmailGroup[]): string {
  return `此邮箱已存在：${groups.map(({ name, count, deleted }) => `${deleted ? "" : "分组"}「${name}」${count} 条`).join("、")}。`;
}

// Keep this read-only indicator separate from the record and editor state.
function LocalLoginNotice({ id }: { id: number }) {
  const [fields, setFields] = useState("");
  useEffect(() => {
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      let pending = "";
      try {
        const status = JSON.parse(await desktop().KeyDesktopControl("localLoginStatus", JSON.stringify({ id: String(id) })));
        pending = [status?.hasPassword === true && "密码", status?.hasTOTP === true && " 2FA"].filter(Boolean).join("和");
      } catch { /* No pending state can be inferred from a failed read. */ }
      if (request === revision) setFields(pending);
    };
    const off = listen("key:local-login-changed", refresh);
    void refresh();
    return () => { revision++; off?.(); };
  }, [id]);
  return fields ? <div role="status" class="notice" data-testid="local-login-pending">
    本机实例已保存{fields}，KeyPouch 记录仍待同步。请保留当前登录。
  </div> : null;
}

export function RecordPanel(props: {
  id: number | null; // null = new record
  initialRecord?: RecordItem;
  me: string;
  antUserId?: number;
  instanceRunning: boolean;
  opening: boolean;
  onOpenLocal: (id: number) => Promise<void>;
  initialDraftId?: string | null;
  registerLeaveGuard?: (guard: (() => Promise<boolean>) | null) => void;
  groups: Group[];
  fields: Field[];
  refreshButton: (record: RecordItem) => ComponentChildren;
  partners: string[];
  defaultGroup: number;
  deletedByDefault: boolean;
  lastEvent: ChangeEvent | null;
  onClose: () => void;
  onTrashChange: (id: number) => void;
  onSaved: (r: RecordItem) => void;
}) {
  const { fields, groups } = props;
  const [rec, setRec] = useState<RecordItem | null>(props.initialRecord ?? null);
  const latestRead = useRef(0);
  const [editBase, setEditBase] = useState<RecordItem | null>(null);
  const [mode, setMode] = useState<"view" | "edit" | "history">(props.id === null ? "edit" : "view");
  const [form, setFormState] = useState<Form>(() => newRecordForm(props.defaultGroup, props.deletedByDefault, fields, props.me));
  const formRef = useRef(form);
  const editBaseRef = useRef<RecordItem | null>(null);
  const draftActive = useRef(props.id === null);
  const backup = useRef<DraftBackup | null>(null);
  const sourceDraft = useRef<RecordDraft | null>(null);
  const mounted = useRef(true);
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [draftStatus, setDraftStatus] = useState<DraftBackupStatus>({ state: "idle", updatedAt: null, error: "" });
  const [users, setUsers] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [outlookMailboxError, setOutlookMailboxError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusyState] = useState(!!props.initialDraftId);
  const busyRef = useRef(busy);
  const setBusy = (value: boolean) => { busyRef.current = value; setBusyState(value); };
  const [conflict, setConflict] = useState<RecordItem | null>(null);
  const [emailMatches, setEmailMatches] = useState<{ username: string; groups: DuplicateEmailGroup[] } | null>(null);
  const [duplicateConfirmation, setDuplicateConfirmation] = useState<{ username: string; groups: DuplicateEmailGroup[]; force: boolean } | null>(null);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [visibility, setVisibility] = useState(() => editorVisibility(true));
  const { showSecrets, showTotp, showCode, showApi, showCardNumber, showOutlookPassword } = visibility;
  const anyVisible = Object.values(visibility).some(Boolean);
  const toggleField = (key: keyof typeof visibility) =>
    setVisibility((current) => ({ ...current, [key]: !current[key] }));
  const [showComparisonSecrets, setShowComparisonSecrets] = useState(false);
  const [testingAPI, setTestingAPI] = useState(false);
  const [apiTestError, setAPITestError] = useState("");
  const [importText, setImportTextState] = useState("");
  const importTextRef = useRef("");
  const [importStatus, setImportStatus] = useState<{ text: string; error: boolean } | null>(null);
  const pendingImportNotes = useRef<string | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  const pendingCopy = useRef<PendingCopy | null>(null);

  const enteredUsername = form.username.trim();
  const emailToCheck = mode === "edit" && enteredUsername.includes("@")
    && enteredUsername.toLowerCase() !== editBase?.username.trim().toLowerCase() ? enteredUsername : "";
  const duplicateGroups = emailMatches?.username === emailToCheck ? emailMatches.groups : [];

  useEffect(() => {
    if (!emailToCheck) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api.checkRecordEmail(emailToCheck, props.id, controller.signal).then(({ groups }) => {
        if (!controller.signal.aborted) setEmailMatches({ username: emailToCheck, groups });
      }).catch(() => { /* The store checks again before saving. */ });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [emailToCheck, props.id]);

  const loadDrafts = async () => {
    try {
      const list = await api.drafts(props.id);
      if (mounted.current) setDrafts(list);
    } catch (e) {
      if (mounted.current) setError(`草稿读取失败：${errMsg(e)}`);
    }
  };
  const backupCurrent = () => {
    if (!draftActive.current) return;
    if (!backup.current) {
      const editor = new DraftBackup(props.id, (status) => {
        if (mounted.current && backup.current === editor) setDraftStatus({ ...status });
      }, () => { if (mounted.current) void loadDrafts(); });
      backup.current = editor;
    }
    backup.current.update({
      base_version: editBaseRef.current?.version ?? null,
      form: formRef.current,
      import_text: importTextRef.current,
      pending_import_notes: pendingImportNotes.current,
    });
  };
  // Persist the event's exact value without waiting for a render or an effect.
  const setForm = (next: Form | ((current: Form) => Form)) => {
    const previous = formRef.current;
    let value = typeof next === "function" ? next(previous) : next;
    if (value.manual_login_status !== undefined && !sameLoginCredentials(value, previous)) {
      value = { ...value, manual_login_status: undefined };
    }
    formRef.current = value;
    setFormState(value);
    backupCurrent();
  };
  const setImportText = (value: string) => {
    importTextRef.current = value;
    setImportTextState(value);
    backupCurrent();
  };
  const preserveDraft = async (whileBusy = false) => {
    if (busyRef.current && !whileBusy) return false;
    cancelCopy();
    try {
      await backup.current?.flush();
      return true;
    } catch (e) {
      if (mounted.current) setError(`草稿保存失败，编辑内容已保留在当前页面：${errMsg(e)}`);
      return false;
    }
  };
  const hydrateForm = (value: Form) => {
    setVisibility(editorVisibility(true));
    formRef.current = value;
    setFormState(value);
    setDuplicateConfirmation(null);
  };

  const cancelCopy = () => {
    clearTimeout(copyTimer.current);
    pendingCopy.current = null;
  };
  const copyNow = (text: string, label: string) => {
    cancelCopy();
    if (text) return copyText(text, label);
  };
  const flushCopy = () => {
    clearTimeout(copyTimer.current);
    const value = pendingCopy.current;
    if (!value) return;
    if (value.kind === "text") return copyNow(value.text, value.label);
    // Saving and the debounce timer share one calculation and clipboard write.
    value.task ??= (async () => {
      try {
        const code = await totpCode(value.secret, Date.now() / 1000);
        const isCurrent = () => pendingCopy.current === value;
        if (code && isCurrent()) await copyText(code, "2FA 验证码", isCurrent);
      } catch {
        if (pendingCopy.current === value) toast("验证码生成失败，请重试");
      } finally {
        if (pendingCopy.current === value) pendingCopy.current = null;
      }
    })();
    return value.task;
  };
  const queueCopy = (text: string, label: string) => {
    cancelCopy();
    if (!text) return;
    pendingCopy.current = { kind: "text", text, label };
    copyTimer.current = window.setTimeout(flushCopy, 600);
  };
  const queueTotpCopy = (secret: string, immediate = false) => {
    cancelCopy();
    if (!base32Decode(secret)?.length) return;
    pendingCopy.current = { kind: "totp", secret };
    if (immediate) void flushCopy();
    else copyTimer.current = window.setTimeout(flushCopy, 600);
  };

  const generatePassword = () => {
    const pw = randomPassword();
    setForm({ ...form, password: pw });
    copyNow(pw, "密码");
  };

  const generateTOTP = () => {
    const secret = newTOTPSecret();
    setForm({ ...form, totp_secret: secret });
    queueTotpCopy(secret, true);
  };
  const onPasswordInput = (password: string) => {
    setForm({ ...form, password });
    queueCopy(password, "密码");
  };

  // Generate at copy time so a debounce crossing a 30-second boundary uses the current code.
  const onTotpInput = (secret: string) => {
    setForm({ ...form, totp_secret: secret });
    queueTotpCopy(secret);
  };
  useEffect(() => cancelCopy, []);

  const refreshedField = fields.find((f) => f.role === "key_refreshed" && !f.archived);
  const refreshedKey = refreshedField?.type === "select" && refreshedField.options.includes("是")
    ? String(refreshedField.id)
    : undefined;
  const refreshedAmount = fields.find((f) => f.role === "key_refreshed_amount" && !f.archived);
  const subscriptionField = fields.find((f) => f.role === SUBSCRIPTION_ROLE && !f.archived);
  const subscription = rec && subscriptionField ? String(rec.fields[String(subscriptionField.id)] ?? "").trim() : "";
  const emailCodeField = fields.find((f) => f.role === EMAIL_CODE_URL_ROLE && !f.archived);
  const outlookPasswordField = fields.find((f) => f.role === OUTLOOK_PASSWORD_ROLE && f.type === "secret" && !f.archived);
  const emailCodeURL = rec && emailCodeField ? String(rec.fields[String(emailCodeField.id)] ?? "").trim() : "";
  const emailCodeLine = emailCodeURL ? `\n邮箱接码：${emailCodeURL}` : "";
  const saleSummary = rec ? saleInfoText(fields, rec.fields) : "";
  const saleText = rec ? `${SUBSCRIPTION_WARRANTY}\n\nGPT ${saleSummary}` : "";
  const basicAccountText = rec ? [
    SUBSCRIPTION_WARRANTY,
    saleSummary,
    ACCOUNT_TRADE_PROCESS,
    `订阅：${subscription || DEFAULT_SUBSCRIPTION}\n用户名：${rec.username}\n密码：${rec.password ?? ""}`,
  ].join("\n\n") : "";
  const accountText = rec ? `${basicAccountText}\n2FA: ${rec.totp_secret ?? ""}${emailCodeLine}` : "";
  const expiryField = fields.find((f) => f.role === EXPIRY_DATE_ROLE && !f.archived);
  const editing = mode === "edit";
  const panelValues = editing ? form.fields : rec?.fields ?? {};
  const showGrace = !!expiryField && hasGracePeriod(fields, panelValues);
  const notesField = fields.find((f) => f.role === NOTES_ROLE && f.type === "textarea" && !f.archived);
  const rawInfoField = fields.find((f) => f.role === RAW_INFO_ROLE && f.type === "secret" && !f.archived);

  // A restored draft only carries the pending text. Resolve its destinations again on blur/save.
  const withImportNotes = (current: Form, text: string | null, parsed = text ? parseCredentialImport(text) : null): Form => {
    if (!text || !parsed || "error" in parsed) return current;
    const values = { ...current.fields };
    if (notesField) values[notesField.id] = appendCredentialNotes(values[notesField.id] ?? "", text);
    if (rawInfoField && parsed.data.raw_info) {
      values[rawInfoField.id] = appendCredentialNotes(values[rawInfoField.id] ?? "", parsed.data.raw_info);
    }
    return { ...current, fields: values };
  };

  const flushImportNotes = () => {
    const text = pendingImportNotes.current;
    pendingImportNotes.current = null;
    if (text !== null) setForm((current) => withImportNotes(current, text));
  };

  const resetImport = () => {
    pendingImportNotes.current = null;
    setImportText("");
    setImportStatus(null);
  };

  const importCredentials = (text: string, appendNotesNow = true) => {
    const previousCopy = pendingCopy.current;
    cancelCopy();
    pendingImportNotes.current = null;
    backupCurrent();
    const parsed = parseCredentialImport(text);
    if (!parsed) {
      setImportStatus(null);
      return;
    }
    if ("error" in parsed) {
      setImportStatus({ text: parsed.error, error: true });
      return;
    }
    const { data } = parsed;
    const existingEmailURL = emailCodeField ? form.fields[String(emailCodeField.id)] : "";
    const existingRawInfo = rawInfoField && form.fields[rawInfoField.id];
    if (form.username.trim().toLowerCase() !== data.username.toLowerCase()
      && (form.password || form.totp_secret || existingEmailURL || existingRawInfo)) {
      setImportStatus({ text: "已填写凭据，请确认待识别用户名与当前用户名一致，或另建记录。", error: true });
      return;
    }
    if (data.email_code_url !== undefined && !emailCodeField) {
      setImportStatus({ text: "请先在字段设置中启用邮箱接码用途。", error: true });
      return;
    }
    const imported: Form = {
      ...form,
      username: data.username,
      password: data.password ?? form.password,
      totp_secret: data.totp_secret ?? form.totp_secret,
      fields: data.email_code_url !== undefined && emailCodeField
        ? { ...form.fields, [String(emailCodeField.id)]: data.email_code_url }
        : form.fields,
    };
    if (!appendNotesNow && (notesField || (data.raw_info && rawInfoField))) pendingImportNotes.current = text;
    setForm(appendNotesNow ? withImportNotes(imported, text, parsed) : imported);
    if (data.totp_secret !== undefined) queueTotpCopy(data.totp_secret);
    else if (previousCopy?.kind === "totp" && previousCopy.secret === imported.totp_secret) queueTotpCopy(previousCopy.secret);
    const labels = ["用户名"];
    if (data.password !== undefined) labels.push("密码", "2FA 密钥");
    if (data.email_code_url !== undefined) labels.push("邮箱接码");
    const targets = [notesField?.name, data.raw_info && rawInfoField?.name].filter(Boolean);
    const missing = [!notesField && "备注", data.raw_info && !rawInfoField && "原始信息"].filter(Boolean);
    const saved = targets.length ? `原文将追加到${targets.join("和")}。` : "";
    const warning = missing.length ? `${missing.join("和")}字段未启用，无法追加。` : "";
    setImportStatus({ text: `已识别并填入${labels.join("、")}。${saved}${warning}确认后保存。`, error: missing.length > 0 });
  };

  const onUsernameInput = (username: string) => {
    if (hasCredentialPrefix(username)) {
      setImportText(username);
      importCredentials(username);
    } else {
      setForm({ ...form, username });
    }
  };

  const onUsernamePaste = (e: ClipboardEvent) => {
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (!hasCredentialPrefix(text)) return;
    e.preventDefault();
    setImportText(text);
    importCredentials(text);
  };

  const load = async (id: number) => {
    const read = ++latestRead.current;
    try {
      const r = await api.record(id);
      if (mounted.current && read === latestRead.current) setRec((current) => current && current.version > r.version ? current : r);
      return r;
    } catch (e) {
      if (mounted.current && read === latestRead.current) setError(errMsg(e));
      return null;
    }
  };

  // The parent keys this component by record id, so each record gets a fresh mount and
  // initial state comes straight from props (an effect-based reset would run after paint
  // and could wipe input typed in the meantime).
  useEffect(() => {
    mounted.current = true;
    props.registerLeaveGuard?.(preserveDraft);
    void (async () => {
      const current = props.id !== null ? await load(props.id) : null;
      if (!mounted.current) return;
      if (props.initialDraftId) await recoverDraft(props.initialDraftId, current, true);
      await loadDrafts();
    })();
    api
      .users()
      .then((us) => setUsers(us.filter((u) => !u.disabled).map((u) => u.username)))
      .catch(() => {});
    return () => {
      mounted.current = false;
      props.registerLeaveGuard?.(null);
      backup.current?.dispose();
    };
  }, []);

  // The initial read covers events from before this panel opened. Keep changes
  // received during a save or draft restore pending until that operation ends.
  const handledEvent = useRef(props.lastEvent);
  useEffect(() => {
    const ev = props.lastEvent;
    const id = props.id;
    if (!ev || ev === handledEvent.current || id === null || (ev.id !== 0 && ev.id !== id)) return;
    if (busyRef.current && !testingAPI && ev.action !== "login_result") return;
    handledEvent.current = ev;
    // Refresh the saved snapshot only. The form and its original version
    // remain the user's draft, including when a batch changed other rows.
    const pending = load(id);
    const read = latestRead.current;
    void pending.then((latest) => {
      if (!latest || !mounted.current || read !== latestRead.current) return;
      if (draftActive.current && editBaseRef.current && latest.version !== editBaseRef.current.version) {
        const change = ev.by ? `${ev.by} 刚刚修改了此记录` : "此记录已有修改";
        setNotice(`${change}，保存时会提示冲突`);
      } else if (mode === "history" && ev.action !== "api_test" && ev.action !== "login_result") {
        api.history(id).then(setHistory).catch((e) => setError(errMsg(e)));
      }
    });
  }, [props.lastEvent, busy]);

  // A deleted group's numeric ID can be reused. Clear just the draft's
  // destination when we observe its removal, keeping all other input intact.
  const previousGroups = useRef(groups);
  useEffect(() => {
    const id = formRef.current.group_id;
    if (draftActive.current && previousGroups.current.some((g) => g.id === id) && !groups.some((g) => g.id === id)) {
      setForm((current) => ({ ...current, group_id: 0 }));
    }
    previousGroups.current = groups;
  }, [groups]);

  // Deleting a trash-only group changes the recovery destination of its records.
  const missingRecoveryGroup = rec?.deleted_at && !groups.some((g) => g.id === rec.group_id);
  useEffect(() => {
    if (missingRecoveryGroup && props.id !== null) void load(props.id);
  }, [missingRecoveryGroup, props.id]);

  const startEdit = () => {
    if (!rec) return;
    cancelCopy();
    setAPITestError("");
    draftActive.current = false;
    backup.current?.dispose();
    backup.current = null;
    sourceDraft.current = null;
    setDraftStatus({ state: "idle", updatedAt: null, error: "" });
    resetImport();
    editBaseRef.current = rec;
    setEditBase(rec);
    hydrateForm(toForm(rec, fields));
    draftActive.current = true;
    setError("");
    setNotice("");
    setMode("edit");
  };

  const appendSettledPrefix = async () => {
    if (busyRef.current) return;
    if (mode === "edit") {
      const current = formRef.current;
      const prefix = current.prefix.includes(SETTLED_PREFIX) ? current.prefix : current.prefix + SETTLED_PREFIX;
      const nextFields = refreshedKey && current.fields[refreshedKey] !== "是"
        ? { ...current.fields, [refreshedKey]: "是" }
        : current.fields;
      if (prefix !== current.prefix || nextFields !== current.fields) {
        setForm({ ...current, prefix, fields: nextFields });
      }
      return;
    }
    if (mode !== "view" || !rec) return;
    setBusy(true);
    setError("");
    try {
      const updated = await api.appendSettledPrefix(rec.id);
      if (!mounted.current) return;
      setRec((current) => current && current.version > updated.version ? current : updated);
      props.onSaved(updated);
      toast(refreshedKey && updated.fields[refreshedKey] === "是"
        ? "已保存结算标记，key是否已刷为「是」"
        : "「已结算」前缀已保存");
    } catch (e) {
      if (mounted.current) setError(errMsg(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const useOutlookMailbox = async () => {
    if (busyRef.current || !rec || rec.outlook_mailbox_used) return;
    setBusy(true);
    setOutlookMailboxError("");
    try {
      const updated = await api.useOutlookMailbox(rec.id);
      if (!mounted.current) return;
      setRec((current) => current && current.version > updated.version ? current : updated);
      props.onSaved(updated);
      toast("OL 邮箱已追加到备注");
    } catch (e) {
      if (mounted.current) setOutlookMailboxError(errMsg(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const recoverDraft = async (id: string, current: RecordItem | null = rec, initial = false) => {
    if (busyRef.current && !initial) return;
    setBusy(true);
    setError("");
    try {
      if (!(await preserveDraft(true))) return;
      const draft = await api.draft(id);
      if (draft.record_id !== props.id) throw new Error("草稿所属记录不匹配");
      if (props.id !== null && !current) throw new Error("无法读取原记录，草稿仍已保留");
      if (!mounted.current) return;
      draftActive.current = false;
      backup.current?.dispose();
      backup.current = null;
      sourceDraft.current = draft;
      editBaseRef.current = current ? { ...current, version: draft.base_version ?? 0 } : null;
      setEditBase(editBaseRef.current);
      hydrateForm({ ...draft.form, prefix: draft.form.prefix ?? current?.prefix ?? "", fields: { ...draft.form.fields } });
      setAPITestError("");
      importTextRef.current = draft.import_text;
      setImportTextState(draft.import_text);
      pendingImportNotes.current = draft.pending_import_notes;
      setImportStatus(null);
      setConflict(null);
      setNotice(current && draft.base_version !== current.version
        ? "已恢复草稿。正式记录已有更新，保存时会提示冲突。"
        : "已恢复草稿，请确认内容后保存。");
      setMode("edit");
      draftActive.current = true;
      backupCurrent();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const deleteDraft = async (draft: DraftSummary) => {
    if (!confirm("确认移除这份草稿？已保存的历史版本仍会保留。")) return;
    try {
      await api.deleteDraft(draft.id, draft.revision);
      await loadDrafts();
    } catch (e) { setError(errMsg(e)); }
  };

  const clearEditorDrafts = async () => {
    await backup.current?.discard();
    backup.current?.dispose();
    backup.current = null;
    const source = sourceDraft.current;
    if (source) {
      await api.deleteDraft(source.id, source.revision);
      sourceDraft.current = null;
    }
    setDraftStatus({ state: "idle", updatedAt: null, error: "" });
    await loadDrafts();
  };

  const cancelEdit = async () => {
    if (busyRef.current) return;
    setBusy(true);
    try {
      if (!(await preserveDraft(true))) return;
      draftActive.current = false;
      setAPITestError("");
      resetImport();
      setMode("view");
      void loadDrafts();
    } finally { setBusy(false); }
    if (props.id === null) props.onClose();
  };

  const discardDraft = async () => {
    if (!confirm("确认放弃编辑并移除这份草稿？已保存的历史版本仍会保留。")) return;
    setBusy(true);
    cancelCopy();
    let discarded = false;
    try {
      await clearEditorDrafts();
      draftActive.current = false;
      resetImport();
      setMode("view");
      discarded = true;
    } catch (e) { setError(`草稿删除失败：${errMsg(e)}`); }
    finally { setBusy(false); }
    if (discarded && props.id === null) props.onClose();
  };

  const save = async ({ force = false, confirmDuplicateEmail }: { force?: boolean; confirmDuplicateEmail?: string } = {}) => {
    if (busyRef.current || missingGroup) return;
    const currentForm = withImportNotes(formRef.current, pendingImportNotes.current);
    pendingImportNotes.current = null;
    setForm(currentForm);
    setBusy(true);
    setError("");
    try {
      const body = { ...toRecordInput(currentForm, fields), allow_duplicate_email: confirmDuplicateEmail === currentForm.username.trim() || undefined };
      const saving = props.id === null
        ? api.createRecord(body)
        : api.updateRecord(props.id, { ...body, version: editBase!.version, force });
      void Promise.resolve().then(flushCopy).catch(() => toast("复制失败，请手动复制"));
      const r = await saving;
      setRec(r);
      setConflict(null);
      setDuplicateConfirmation(null);
      setNotice("");
      draftActive.current = false;
      const savedBackup = backup.current;
      const recoveredDraft = sourceDraft.current;
      backup.current = null;
      sourceDraft.current = null;
      setDraftStatus({ state: "idle", updatedAt: null, error: "" });
      resetImport();
      setMode("view");
      if (r.deleted_at && !editBase?.deleted_at) toast(`已保存到「${DELETED_GROUP}」`);
      else if (r.group_id !== currentForm.group_id) toast(`已保存到「${SOLD_GROUP}」`);
      else toast("已保存在本机");
      props.onSaved(r);
      void savedBackup?.finishSavedRecord(recoveredDraft)
        .catch(() => toast("记录已保存，草稿归档或清理未完成，请在草稿列表查看。"));
    } catch (e) {
      if (e instanceof ApiError && e.code === "duplicate_email") {
        const groups = e.body.groups as DuplicateEmailGroup[];
        setEmailMatches({ username: currentForm.username.trim(), groups });
        setDuplicateConfirmation({ username: currentForm.username.trim(), groups, force });
      } else {
        setDuplicateConfirmation(null);
        if (e instanceof ApiError && e.code === "conflict") {
          setShowComparisonSecrets(false);
          setConflict(e.body.current as RecordItem);
        } else {
          setError(errMsg(e));
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!rec || busyRef.current || !confirm("将这条记录移入「已删除」？之后可以恢复。")) return;
    setBusy(true);
    try {
      await api.deleteRecord(rec.id);
      toast("已移入「已删除」");
      props.onTrashChange(rec.id);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    if (!rec || busyRef.current) return;
    setBusy(true);
    try {
      const r = await api.restoreRecord(rec.id);
      toast(`已恢复到「${groupName(r.group_id)}」`);
      props.onTrashChange(r.id);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const showHistory = async () => {
    if (props.id === null) return;
    setShowComparisonSecrets(false);
    setMode("history");
    try {
      setHistory(await api.history(props.id));
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const { account: accountProfit, total: panelProfit } = recordProfits(fields, panelValues);
  const shareText = () => {
    const p = panelProfit;
    if (p === null) return <span class="muted">—</span>;
    const bf = fields.find((f) => f.role === BUYER_ROLE && !f.archived);
    const buyer = bf ? String(panelValues[String(bf.id)] ?? "") : "";
    const s = split(p, buyer, props.partners);
    if (s) return fmtShares(s);
    return <span class="muted">{props.partners.length !== 2 ? "请在业务设置中选择两位合伙人" : !buyer ? "未填收购人，无法分成" : `收购人「${buyer}」不是已配置的合伙人`}</span>;
  };

  const groupName = (id: number) => groups.find((g) => g.id === id)?.name ?? `#${id}`;
  const wasDeleted = Boolean(editBase?.deleted_at);
  const saveAsDeleted = form.deleted ?? wasDeleted;
  const missingGroup = editing && !groups.some((g) => g.id === form.group_id);
  const autoSold = editing && !missingGroup && !saveAsDeleted && isSold(fields, form.fields);
  const soldGroup = autoSold ? groups.find((g) => g.name === SOLD_GROUP) : undefined;
  const apiField = fields.find((f) => f.role === OFFICIAL_API_KEY_ROLE && f.type === "secret" && !f.archived);
  const panelFields = fields.filter((f) => {
    if (f.archived || f === notesField || f === rawInfoField || f === subscriptionField || f === emailCodeField || f === outlookPasswordField) return false;
    if (!editing && f.hidden) return f === expiryField && showGrace;
    return f !== refreshedAmount || !refreshedField || panelValues[refreshedField.id] === "是";
  });

  const apiFieldKey = String(apiField?.id);
  const savedAPIKey = String(rec?.fields[apiFieldKey] ?? "");
  const apiValue = mode === "edit" ? (form.fields[apiFieldKey] ?? "").trim() : savedAPIKey;
  const savedTest = apiValue === savedAPIKey && rec?.api_test?.field_id === apiField?.id ? rec?.api_test : undefined;
  const receipt = mode === "edit" && form.api_test_receipt?.field_id === apiField?.id ? form.api_test_receipt : undefined;
  const apiResult = receipt && (!savedTest || receipt.tested_at > savedTest.tested_at) ? receipt : savedTest;

  const testAPI = async () => {
    if (!apiField || !apiValue || busyRef.current) return;
    setBusy(true);
    setTestingAPI(true);
    setAPITestError("");
    try {
      if (rec && apiValue === savedAPIKey) {
        const result = await api.testRecordAPI(rec.id, apiField.id, rec.version, Boolean(rec.deleted_at));
        if (mounted.current) setRec((current) => {
          if (!current || current.fields[apiFieldKey] !== apiValue) return current;
          if (current.api_test && current.api_test.tested_at > result.tested_at) return current;
          return { ...current, api_test: result };
        });
      } else {
        const tested = await api.testInputAPI(props.id, apiField.id, apiValue, Boolean(rec?.deleted_at));
        if (mounted.current && draftActive.current && formRef.current.fields[apiFieldKey]?.trim() === apiValue) {
          setForm((current) => ({ ...current, api_test_receipt: tested }));
        }
      }
    } catch (e) {
      if (mounted.current) {
        setAPITestError(errMsg(e));
        if (e instanceof ApiError && e.code === "api_key_changed" && props.id !== null) void load(props.id);
      }
    } finally {
      if (mounted.current) {
        setTestingAPI(false);
        setBusy(false);
      }
    }
  };
  const testButton = <button type="button" class={mode === "view" ? "small" : ""} aria-label="测试API" data-testid="test-api"
    title="需联网。使用当前密钥向 OpenAI 发送一次简短的模型请求，可能产生少量费用" disabled={!apiValue || busy} onClick={testAPI}>
    {testingAPI ? "测试中…" : "测试"}
  </button>;
  const testStatus = <div class="api-test-status" role="status" data-testid="api-test-result">
    {apiValue && (apiResult ? <>
      <span class={apiResult.status === "available" ? "ok" : "err"}>{apiTestLabels[apiResult.status]}</span>
      {" · "}<time dateTime={apiResult.tested_at}>{fmtTime(apiResult.tested_at, true)}</time>
      {apiResult === receipt && " · 随记录保存"}
    </> : "尚未测试")}
    {apiTestError && <div class="err">{apiTestError}</div>}
  </div>;

  const setField = (k: string, v: string) => {
    const changedKey = k === apiFieldKey && v.trim() !== apiValue;
    if (changedKey) setAPITestError("");
    setForm((current) => ({ ...current, fields: { ...current.fields, [k]: v },
      api_test_receipt: changedKey ? undefined : current.api_test_receipt }));
  };

  const fieldInput = (f: Field): ComponentChildren => {
    const k = String(f.id);
    const v = f.role === "key_refreshed" || isSettlementRole(f.role)
      ? form.fields[k] || "否" : form.fields[k] ?? (f.role === API_PROFIT_ROLE ? "0" : "");
    const tid = `field-${f.name}`;
    const onInput = (e: Event) => setField(k, (e.currentTarget as HTMLInputElement).value);
    if (f === rawInfoField || f === notesField) {
      return <textarea class={showSecrets ? "" : "masked-input"} id={`record-${f.role}`} data-testid={tid} autocomplete="off" spellcheck={false} autocapitalize="off" value={v} onInput={onInput} />;
    }
    if (isBillingRole(f.role)) {
      return <input data-testid={tid} aria-label={f.name} value={v} onInput={onInput}
        type={f.type === "date" ? "date" : isSensitiveField(f) && !showSecrets ? "password" : "text"}
        inputMode={f.role === BILLING_CARD_LAST4_ROLE ? "numeric" : f.type === "number" ? "decimal" : undefined}
        autocomplete="off" spellcheck={false} placeholder={billingPlaceholders[f.role]} />;
    }
    if (f.role === "purchase_region" && f.type === "text") {
      return <>
        <input data-testid={tid} value={v} onInput={onInput} list={`purchase-region-${f.id}`} placeholder="例如：菲区、美区、埃及、智利" />
        <datalist id={`purchase-region-${f.id}`}>
          {["菲区", "美区", "埃及", "智利"].map((region) => <option key={region} value={region} />)}
        </datalist>
      </>;
    }
    if (f.role === OFFICIAL_API_KEY_ROLE && f.type === "secret") {
      return (
        <><div class="row api-key-row">
          <input id="record-api" data-testid={tid} type={showApi ? "text" : "password"} autocomplete="off" spellcheck={false} autocapitalize="off" placeholder="API 密钥（可留空）" value={v} onInput={onInput} />
          <button type="button" aria-label={showApi ? "隐藏API" : "显示API"} aria-pressed={showApi} aria-controls="record-api" data-testid="toggle-api-visibility" onClick={() => toggleField("showApi")}>{showApi ? "隐藏" : "显示"}</button>
          <button type="button" aria-label="复制API" data-testid="copy-input-api" disabled={!v} onClick={() => copyNow(v, "API")}>复制</button>
          {testButton}
        </div>{testStatus}</>
      );
    }
    if (f.role === PAYMENT_CARD_NUMBER_ROLE && f.type === "secret") {
      return (
        <div class="row">
          <input id="record-payment-card" aria-label={f.name} data-testid={tid} type={showCardNumber ? "text" : "password"}
            inputMode="numeric" autocomplete="off" spellcheck={false} value={v} onInput={onInput} />
          <button type="button" aria-label={`${showCardNumber ? "隐藏" : "显示"}${f.name}`} aria-pressed={showCardNumber}
            aria-controls="record-payment-card" data-testid="toggle-card-number" onClick={() => toggleField("showCardNumber")}>
            {showCardNumber ? "隐藏" : "显示"}
          </button>
        </div>
      );
    }
    if (f === outlookPasswordField) {
      return (
        <>
          <div class="row">
            <label for="record-outlook-password">{fieldLabel(f)}</label>
            <button type="button" class="link" aria-label={`${showOutlookPassword ? "隐藏" : "显示"}${f.name}`} aria-pressed={showOutlookPassword}
              aria-controls="record-outlook-password" data-testid="toggle-outlook-password" onClick={() => toggleField("showOutlookPassword")}>
              {showOutlookPassword ? "隐藏" : "显示"}
            </button>
            <button type="button" class="link" aria-label={`生成${f.name}`} data-testid="generate-outlook-password" onClick={() => {
              const password = randomPassword();
              setField(k, password);
              copyNow(password, f.name);
            }}>生成</button>
          </div>
          <div class="row">
            <input id="record-outlook-password" data-testid={tid} type={showOutlookPassword ? "text" : "password"}
              autocomplete="new-password" spellcheck={false} autocapitalize="off" placeholder="可留空" value={v} onInput={(e) => {
                const password = e.currentTarget.value;
                setField(k, password);
                queueCopy(password, f.name);
              }} />
            <button type="button" aria-label={`复制${f.name}`} data-testid="copy-input-outlook-password" disabled={!v} onClick={() => copyNow(v, f.name)}>复制</button>
          </div>
        </>
      );
    }
    if (f.role === EMAIL_CODE_URL_ROLE && f.type === "text") {
      return (
        <div class="row">
          <input type={showSecrets ? "text" : "password"} data-testid={tid} inputMode="url" autocomplete="off" spellcheck={false} autocapitalize="off" placeholder="邮箱接码网址（可留空）" value={v} onInput={onInput} />
          <button type="button" aria-label="复制邮箱接码" data-testid="copy-input-email-code" disabled={!v.trim()} onClick={() => copyNow(v.trim(), "邮箱接码")}>复制</button>
        </div>
      );
    }
    if ((f.role === "key_refreshed" || isSettlementRole(f.role)) && f.type === "select") {
      return (
        <select data-testid={tid} class={fieldValueClass(f, v)} value={v} onChange={onInput}>
          {f.options.map((option) => <option key={option} value={option}>{option}</option>)}
          {v && !f.options.includes(v) && <option value={v}>{v}</option>}
        </select>
      );
    }
    if (f.role === "key_refreshed_amount" && f.type === "number") {
      return <div class="row"><span>$</span><input aria-label="已刷金额（美元）" data-testid={tid} type="text" inputMode="decimal" placeholder="例如 100.1" value={v} onInput={onInput} /></div>;
    }
    if (f.role === BUYER_ROLE && f.type === "text") {
      const buyers = [...new Set([...users, ...props.partners])];
      return (
        <select data-testid={tid} value={v} onChange={onInput}>
          <option value="">（未选择）</option>
          {buyers.map((u) => (
            <option value={u}>{u}</option>
          ))}
          {v && !buyers.includes(v) && <option value={v}>{v}</option>}
        </select>
      );
    }
    switch (f.type) {
      case "textarea":
        return <textarea data-testid={tid} value={v} onInput={onInput} />;
      case "number":
        // A numeric input coerces incomplete or invalid values to empty before the draft sees them.
        return <input data-testid={tid} type="text" inputMode="decimal" value={v} onInput={onInput} />;
      case "date":
        return <DateParts testid={tid} value={v} onChange={(nv) => setField(k, nv)} defaultOnPick={f.role === SALE_DATE_ROLE ? today : undefined} />;
      case "select":
        return (
          <select class={fieldValueClass(f, v)} data-testid={tid} value={v} onChange={onInput}>
            <option value="">（未选择）</option>
            {f.options.map((o) => (
              <option class={fieldValueClass(f, o)} value={o}>{o}</option>
            ))}
            {v && !f.options.includes(v) && <option value={v}>{v}</option>}
          </select>
        );
      case "secret":
        return <input data-testid={tid} type={showSecrets ? "text" : "password"} autocomplete="off" spellcheck={false} autocapitalize="off" value={v} onInput={onInput} />;
      default:
        return <input data-testid={tid} value={v} onInput={onInput} />;
    }
  };

  const editField = (f: Field) => (
    <div key={f.id} data-field-role={f.role || undefined} data-accent={fieldAccent(f, form.fields[f.id])}>
      {f !== outlookPasswordField && <label for={f === rawInfoField || f === notesField ? `record-${f.role}` : undefined}>{fieldLabel(f)}</label>}
      {fieldInput(f)}
    </div>
  );

  const detailField = (f: Field, actions?: VNode | null) => {
    const v = rec?.fields[String(f.id)];
    const link = f.role === BILLING_INVOICE_ROLE ? invoiceLink(v) : undefined;
    return (
      <dl class="kv" key={f.id} data-field-role={f.role || undefined} data-accent={fieldAccent(f, v)}>
        <dt>{f.name}</dt>
        <dd class={fieldValueClass(f, v)} data-testid={`view-field-${f.name}`}>
          {f === apiField ? (
            <>
              <SecretValue value={String(v ?? "")} what={f.name}>{testButton}</SecretValue>
              {testStatus}
            </>
          ) : v === undefined || v === "" ? (
            <span class="muted">—</span>
          ) : isSensitiveField(f) ? (
            <SecretValue value={String(v)} what={f.name} href={link} copyId={f === emailCodeField ? "copy-email-code" : undefined} />
          ) : (
            fmtValue(f, v)
          )}
        </dd>
        {actions && <dd class="note-actions">{actions}</dd>}
      </dl>
    );
  };

  const renderField = (field: Field) => editing ? editField(field) : detailField(field);

  const renderRow = (row: Field[]) => {
    const first = row[0];
    if (first === expiryField) {
      const deadline = showGrace ? graceDeadline(fields, panelValues) : "";
      return (
        <div class="field-row" key={first.id}>
          {(editing || !first.hidden) && renderField(first)}
          {showGrace && (editing ? (
            <div>
              <label>宽限截止日期（到期后 14 天）</label>
              <div data-testid="input-grace-deadline">{deadline || <span class="muted">选择完整到期日期后自动计算</span>}</div>
            </div>
          ) : (
            <dl class="kv">
              <dt>宽限截止日期</dt>
              <dd data-testid="view-grace-deadline">{deadline || <span class="muted">—</span>}</dd>
            </dl>
          ))}
        </div>
      );
    }
    if (resourceRoles.includes(first.role)) {
      return <div class="field-row resource-values" key={first.id}>{row.map(renderField)}</div>;
    }
    if (row.length === 1 && first !== refreshedField) return renderField(first);
    const amountAndDate = (first.role === "cost" || first.role === "sale") && row.some((f) => f.type === "date");
    return <div class={amountAndDate ? "field-row transaction-amounts" : "field-row"} key={first.id}>{row.map(renderField)}</div>;
  };

  const renderSections = () => {
    const byRole = new Map(panelFields.map((f) => [f.role, f]));
    const assigned = new Set<Field>();
    const takeRow = (roles: string[]) => {
      const row = roles.map((role) => byRole.get(role)).filter((f) => f !== undefined);
      for (const f of row) assigned.add(f);
      return row;
    };
    const sections = recordSections.map(({ title, rows, showProfit }) => {
      const available = rows.map((roles) => {
        const row = takeRow(roles);
        if (roles[0] === SETTLED_ROLE) return <div class="field-row" key="account-profit">
          <dl class="kv">
            <dt>账号盈利</dt>
            <dd class={profitClass(accountProfit)} data-testid={editing ? "input-account-profit" : "view-account-profit"}>{fmtProfit(accountProfit) || "—"}</dd>
          </dl>
          {row.map(renderField)}
        </div>;
        return row.length ? renderRow(row) : null;
      });
      if (!available.some(Boolean) && !showProfit) return null;
      return <RecordSection key={title} title={title}>
        {available}
        {showProfit && <dl class="kv profit-summary">
          <dt>总盈利</dt>
          <dd class={profitClass(panelProfit)} data-testid={editing ? "input-profit" : "view-profit"}>
            {fmtProfit(panelProfit) || <span class="muted">{editing ? "填写出售金额或 API 盈利后自动计算" : "—"}</span>}
          </dd>
          <dt>{editing ? "分成（收购人 5 成，另一人 5 成）" : "分成"}</dt>
          <dd class={profitClass(panelProfit) + " share"} data-testid={editing ? "input-split" : "view-split"}>{shareText()}</dd>
        </dl>}
      </RecordSection>;
    });
    const billing = billingRoles.map(takeRow).filter((row) => row.length > 0);
    const otherFields = panelFields.filter((f) => !assigned.has(f));
    if (billing.length || otherFields.length) sections.push(<RecordSection title="账单信息" key="billing">
      {billing.map(renderRow)}
      {additionalFieldRows(otherFields, editing).map(renderRow)}
    </RecordSection>);
    return sections;
  };

  // ---- conflict diff ----
  const conflictRows = () => {
    if (!conflict) return [];
    const cur = toForm(conflict);
    const rows: { label: string; mine: string; theirs: string; secret: boolean }[] = [];
    const add = (label: string, mine: string, theirs: string, secret = false) => {
      if (mine !== theirs) rows.push({ label, mine, theirs, secret });
    };
    add("用户名前缀", form.prefix, cur.prefix);
    add("用户名", form.username, cur.username);
    add("密码", form.password, cur.password, true);
    add("2FA 密钥", form.totp_secret, cur.totp_secret, true);
    add("能否登录", loginStatusLabel(formLoginStatus(form, conflict)), loginStatusLabel(conflict.login_status));
    add("分组", groupName(form.group_id), groupName(cur.group_id));
    for (const f of fields) {
      let mine = form.fields[String(f.id)] ?? "";
      if (f.type === "date" && !isFullDate(mine)) mine = "";
      add(f.name, mine, cur.fields[String(f.id)] ?? "", isSensitiveField(f));
    }
    return rows;
  };

  const username = rec ? renderUsername(rec) : "";
  const title = props.id === null ? "新建记录" : rec ? username || "（无用户名）" : "加载中…";
  const formDisabled = busy || !!duplicateConfirmation;
  const settledPrefixTitle = "添加「已结算」前缀" + (refreshedKey ? "并将 key是否已刷设为「是」" : "");
  const settledPrefixButton = (position: "top" | "bottom") => (
    <button type="button" class={position === "top" ? "small" : undefined} data-testid={`settled-prefix-${position}`}
      title={mode === "view" ? settledPrefixTitle + "，立即保存" : settledPrefixTitle}
      disabled={formDisabled} onClick={appendSettledPrefix}>
      {SETTLED_PREFIX}
    </button>
  );
  const outlookMailboxEmail = rec?.outlook_mailbox_email;
  const outlookMailboxActions = rec && <>
    <button type="button" data-testid="use-outlook-mailbox" disabled={busy || rec.outlook_mailbox_used} onClick={useOutlookMailbox}>
      {rec.outlook_mailbox_used ? "已使用 OL 邮箱" : "使用 OL 邮箱"}
    </button>
    {outlookMailboxEmail && (
      <button type="button" class="small" data-testid="copy-outlook-mailbox-email" onClick={() => copyText(outlookMailboxEmail, "OL 邮箱地址")}>
        复制 OL 邮箱地址
      </button>
    )}
    {outlookMailboxError && !rec.outlook_mailbox_used && <p class="err" role="alert" data-testid="outlook-mailbox-error">{outlookMailboxError}</p>}
  </>;
  const availableDrafts = drafts.filter((draft) => mode !== "edit" || (draft.id !== backup.current?.id && draft.id !== sourceDraft.current?.id));
  const editLoginStatus = formLoginStatus(form, rec);

  return (
    <aside class={mode === "history" ? "panel" : "panel panel-wide"} data-testid="record-panel">
      <div class="head">
        <h3 data-testid="panel-title">{title}</h3>
        {props.id !== null && mode !== "edit" && (
          <>
            <button class={"small tab" + (mode === "view" ? " active" : "")} data-testid="tab-view" onClick={() => setMode("view")}>
              详情
            </button>
            <button class={"small tab" + (mode === "history" ? " active" : "")} data-testid="tab-history" onClick={showHistory}>
              历史
            </button>
          </>
        )}
        {mode === "view" && rec && (
          <button class="small primary" data-testid="edit-record" disabled={busy} onClick={startEdit}>
            编辑
          </button>
        )}
        {mode === "edit" && (
          <button type="submit" form="record-form" class="small primary" data-testid="save-record-top" disabled={formDisabled || missingGroup}>
            保存
          </button>
        )}
        {(mode === "edit" || (mode === "view" && rec)) && settledPrefixButton("top")}
        <button class="small" data-testid="panel-close" disabled={busy} onClick={props.onClose}>
          关闭
        </button>
      </div>
      {error && <div class="err" data-testid="panel-error">{error}</div>}
      {notice && <div class="notice" data-testid="panel-notice">{notice}</div>}
      {availableDrafts.length > 0 && (
        <div class="notice" data-testid="draft-notice">
          <div>发现未保存的草稿，可恢复后继续编辑。</div>
          <DraftRows drafts={availableDrafts} busy={busy}
            onRestore={(draft) => recoverDraft(draft.id)} onDelete={deleteDraft} />
        </div>
      )}

      {mode === "view" && rec && (
        <div class="record-body" data-testid="record-view">
          {rec.deleted_at && <div class="notice" data-testid="deleted-info">{fmtTime(rec.deleted_at)} 移入「已删除」，恢复时将进入「{groupName(rec.group_id)}」。</div>}
          <RecordSection title="账号信息">
            {props.antUserId && !rec.deleted_at && rec.id === props.id && (
              <LocalLoginNotice key={`${props.antUserId}:${rec.id}`} id={rec.id} />
            )}
            <div class="field-row">
              <dl class="kv">
                <dt>分组</dt>
                <dd data-testid="view-group">{recordGroupName(rec, groups)}</dd>
              </dl>
              {subscriptionField && !subscriptionField.hidden && detailField(subscriptionField)}
            </div>
            <dl class="kv credential-values">
              <dt>用户名</dt>
              <dd class="secret-row">
                <span class="value" data-testid="view-username">{username || <span class="muted">（空）</span>}</span>
                {rec.username && <button class="small" data-testid="copy-view-username" aria-label="复制用户名" onClick={() => copyText(rec.username, "用户名")}>复制</button>}
              </dd>
              <dt>密码</dt>
              <dd><SecretValue value={rec.password ?? ""} what="密码" testid="view-password" /></dd>
              <dt>2FA {rec.totp_invalid ? <span class="totp-invalid" data-testid="totp-invalid">失效</span> : null}</dt>
              <dd>
                {rec.totp_secret ? (
                  <>
                    <TotpCode secret={rec.totp_secret} />
                    <SecretValue value={rec.totp_secret} what="2FA 密钥" testid="view-totp-secret" />
                  </>
                ) : <span class="muted">（未设置）</span>}
              </dd>
            </dl>
            <dl class="kv">
              <dt>已登录</dt>
              <dd data-testid="view-logged-in" data-flag-highlight={rec.logged_in ? "logged_in" : undefined}>{rec.logged_in ? "是" : "否"}</dd>
              <dt>已退款</dt>
              <dd data-testid="view-refunded" data-flag-highlight={rec.refunded ? "refunded" : undefined}>{rec.refunded ? "是" : "否"}</dd>
              <dt>能否登录</dt>
              <dd data-testid="view-login-status" data-login-status={rec.login_status} aria-live="polite">{loginStatusLabel(rec.login_status)}</dd>
              <dt>调度</dt>
              <dd data-testid="view-schedulable" class={rec.schedulable_known && rec.schedulable ? "ok" : "muted"}>
                {rec.schedulable_known ? (rec.schedulable ? "已开启" : "已关闭") : "未知"}
              </dd>
            </dl>
            {outlookPasswordField && !outlookPasswordField.hidden && detailField(outlookPasswordField)}
            {emailCodeField && !emailCodeField.hidden && detailField(emailCodeField)}
          </RecordSection>
          {renderSections()}
          <RecordSection title="记录信息">
            <div class="field-row">
              <dl class="kv">
                <dt>记录人</dt>
                <dd data-testid="view-recorder">{rec.created_by || "—"}</dd>
              </dl>
              <dl class="kv">
                <dt>创建时间</dt>
                <dd data-testid="view-created-at">
                  <time dateTime={rec.created_at}>{fmtTime(rec.created_at)}</time>
                </dd>
              </dl>
            </div>
            <dl class="kv">
              <dt>最后修改</dt>
              <dd data-testid="view-updated-by">
                {rec.updated_by || "系统"} · {fmtTime(rec.updated_at)}
              </dd>
            </dl>
          </RecordSection>
          {rawInfoField && !rawInfoField.hidden && detailField(rawInfoField)}
          {notesField && !notesField.hidden ? detailField(notesField, outlookMailboxActions) : <div>{outlookMailboxActions}</div>}
          {!rec.deleted_at && (
            <section class="local-instance" aria-label="本机浏览器实例">
              <button type="button" class={props.instanceRunning ? "ant-instance-open" : "primary"}
                data-testid="ant-create-instance" disabled={props.opening} onClick={() => props.onOpenLocal(rec.id)}>
                {props.opening ? "正在打开…" : props.instanceRunning ? "切到本机实例" : "打开本机实例"}
              </button>
              <span class="muted">{props.instanceRunning ? "运行中" : "首次打开时创建或关联实例"}</span>
            </section>
          )}
          {props.antUserId && !rec.deleted_at && (
            <AntBrowser userId={props.antUserId} recordId={rec.id} outlookMailboxUsed={rec.outlook_mailbox_used === true} />
          )}
          <div class="actions export-actions">
            <button class="primary" data-testid="edit-record-bottom" disabled={busy} onClick={startEdit}>
              编辑
            </button>
            {settledPrefixButton("bottom")}
            {props.refreshButton(rec)}
            {!rec.deleted_at && <GPTPluginAccess key={`${rec.id}:${rec.username}`} recordId={rec.id} email={rec.username.trim()} />}
            <button data-testid="copy-basic-account" title="复制售卖说明及订阅、用户名和密码" onClick={() => copyNow(basicAccountText, "简版帐密")}>
              导出简版帐密
            </button>
            <button data-testid="copy-account" title="复制用户名、密码、2FA 密钥与接码地址" onClick={() => copyNow(accountText, "帐密")}>
              导出帐密
            </button>
            <button data-testid="copy-key-info" onClick={() => copyNow(keyInfoText(fields, rec), "key信息")}>
              导出key信息
            </button>
            <span class="sale-export">
              <button data-testid="copy-sale-info" aria-describedby="sale-info-preview" onClick={() => copyNow(saleText, "售卖信息")}>
                导出售卖信息
              </button>
              <span class="sale-export-preview" id="sale-info-preview" role="tooltip" data-testid="sale-info-preview">{saleText}</span>
            </span>
            {rec.deleted_at ? (
              <button class="primary" data-testid="restore-record" disabled={busy} onClick={restore}>恢复记录</button>
            ) : (
              <button class="danger" data-testid="delete-record" disabled={busy} onClick={remove}>删除</button>
            )}
            <button class="record-close" data-testid="panel-close-bottom" onClick={props.onClose}>
              关闭
            </button>
          </div>
        </div>
      )}

      {mode === "edit" && (
        <form
          id="record-form"
          data-testid="record-form"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div class={`draft-status ${draftStatus.state === "error" ? "err" : "muted"}`} data-testid="draft-status" role="status">
            {draftStatus.state === "saved" ? `草稿已保存在本机 · ${fmtTime(draftStatus.updatedAt)}`
              : draftStatus.state === "error" ? `草稿保存失败：${draftStatus.error}，请保持当前页面并重试。`
              : draftStatus.state === "saving" ? "正在保存草稿…" : "修改后自动保存草稿，关闭或取消编辑仍会保留。"}
            {draftStatus.state === "error" && <button type="button" class="link" onClick={() => preserveDraft()}>重试保存</button>}
          </div>
          <fieldset class="record-fields record-body" disabled={formDisabled}>
            <RecordSection title="账号信息">
              <div class="field-row">
                <div>
                  <label for="record-group">分组</label>
                  <select
                    id="record-group"
                    data-testid="input-group"
                    value={missingGroup ? "" : saveAsDeleted ? "deleted" : autoSold ? String(soldGroup?.id ?? "") : String(form.group_id)}
                    disabled={autoSold || groups.length === 0}
                    aria-invalid={missingGroup || undefined}
                    aria-describedby={autoSold ? "auto-sold-group" : undefined}
                    onChange={(e) => {
                      const value = e.currentTarget.value;
                      const deleted = value === "deleted";
                      setForm((current) => ({
                        ...current,
                        group_id: deleted ? (missingGroup ? groups[0]?.id ?? 0 : current.group_id) : Number(value),
                        deleted: deleted === wasDeleted ? undefined : deleted,
                      }));
                    }}
                  >
                    {missingGroup && <option disabled value="">{groups.length ? "原分组已删除，请重新选择" : "请先新建分组"}</option>}
                    {autoSold && !soldGroup && <option value="">{SOLD_GROUP}</option>}
                    {recordGroupChoices(groups).map((g) => <option key={g.id} value={String(g.id)}>{g.name}</option>)}
                  </select>
                  {autoSold && <small id="auto-sold-group" class="muted">保存时自动归入「{SOLD_GROUP}」</small>}
                </div>
                {subscriptionField && editField(subscriptionField)}
              </div>
              <div class="credential-import">
                <label for="credential-import">快速识别</label>
                <textarea
                  class={showSecrets ? "" : "masked-input"}
                  id="credential-import"
                  data-testid="credential-import"
                  rows={3}
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  placeholder={"name@example.com\n密码原文\nBase32 种子"}
                  value={importText}
                  onInput={(e) => {
                    const text = (e.currentTarget as HTMLTextAreaElement).value;
                    const { inputType } = e as InputEvent;
                    // Only complete paste/drop events append now; typing and IME edits wait for blur/save.
                    const appendNotesNow = inputType === "insertFromPaste" || inputType === "insertFromDrop";
                    setImportText(text);
                    importCredentials(text, appendNotesNow);
                  }}
                  onBlur={flushImportNotes}
                />
                <div class="muted">三行可带「用户名／Email」「密码／Pass」「2FA」标签，支持中英文冒号。也可粘贴「邮箱----密码----2FA种子」或「邮箱----邮箱接码网址」。种子后可用 ---- 附加信息，整行原文会追加到备注。</div>
                <div class="muted">「邮箱 | 密码 | 令牌 | 客户端 ID」只提取邮箱，整行追加到备注和原始信息。</div>
                {importStatus && <div class={importStatus.error ? "err" : "ok"} role="status" data-testid="credential-import-status">{importStatus.text}</div>}
              </div>
              <label for="record-prefix">用户名前缀（可选）</label>
              <input id="record-prefix" data-testid="input-prefix" autocomplete="off" value={form.prefix} onInput={(e) => {
                const prefix = e.currentTarget.value;
                setForm((current) => ({ ...current, prefix }));
              }} />
              <label for="record-username">用户名</label>
              <div class="row">
                <input id="record-username" data-testid="input-username" autocomplete="off" value={form.username} onInput={(e) => onUsernameInput(e.currentTarget.value)} onPaste={onUsernamePaste}
                  aria-describedby={duplicateGroups.length ? "record-email-warning" : undefined} />
                <button type="button" aria-label="复制用户名" data-testid="copy-input-username" disabled={!form.username} onClick={() => copyNow(form.username, "用户名")}>复制</button>
              </div>
              {duplicateGroups.length > 0 && <div class="notice" id="record-email-warning" role="status" data-testid="duplicate-email-warning">
                {duplicateEmailMessage(duplicateGroups)}
              </div>}
              <label>
                密码{" "}
                <button type="button" class="link" data-testid="toggle-editor-secrets" onClick={() => setVisibility(editorVisibility(!anyVisible))}>
                  {anyVisible ? "隐藏敏感值" : "显示敏感值"}
                </button>{" "}
                <button type="button" class="link" aria-label="生成密码" data-testid="generate-password" onClick={generatePassword}>
                  生成
                </button>
              </label>
              <div class="row">
                <input data-testid="input-password" type={showSecrets ? "text" : "password"} autocomplete="new-password" spellcheck={false} autocapitalize="off" value={form.password} onInput={(e) => onPasswordInput((e.currentTarget as HTMLInputElement).value)} />
                <button type="button" aria-label="复制密码" data-testid="copy-input-password" disabled={!form.password} onClick={() => copyNow(form.password, "密码")}>复制</button>
              </div>
              <label>
                2FA 密钥（Base32）{" "}
                {rec?.totp_invalid && sameLoginCredentials(form, rec) ? <span class="totp-invalid" data-testid="edit-totp-invalid">失效</span> : null}{" "}
                <button type="button" class="link" aria-label={showTotp ? "隐藏2FA种子" : "显示2FA种子"} aria-pressed={showTotp} aria-controls="record-totp" data-testid="toggle-totp-visibility" onClick={() => toggleField("showTotp")}>
                  {showTotp ? "隐藏" : "显示"}
                </button>{" "}
                <button type="button" class="link" aria-label="生成2FA密钥" data-testid="generate-totp" onClick={generateTOTP}>生成</button>
              </label>
              <div class="row">
                <input id="record-totp" data-testid="input-totp" type={showTotp ? "text" : "password"} autocomplete="off" spellcheck={false} autocapitalize="off" value={form.totp_secret} onInput={(e) => onTotpInput((e.currentTarget as HTMLInputElement).value)} />
                <button type="button" aria-label="复制2FA密钥" data-testid="copy-input-totp" disabled={!form.totp_secret.trim()} onClick={() => copyNow(form.totp_secret.trim(), "2FA 密钥")}>复制</button>
              </div>
              {form.totp_secret.trim() && <TotpCode secret={form.totp_secret} visibility={{
                shown: showCode, toggle: () => toggleField("showCode"),
              }} />}
              <label for="record-login-status">能否登录</label>
              <select id="record-login-status" data-testid="input-login-status" value={editLoginStatus} data-login-status={editLoginStatus}
                onChange={(e) => setForm({ ...form, manual_login_status: e.currentTarget.value as LoginStatus })}>
                {LOGIN_STATUSES.map((status) => <option key={status} value={status}>{loginStatusLabel(status)}</option>)}
              </select>
              {outlookPasswordField && editField(outlookPasswordField)}
              {emailCodeField && (
                <>
                  <label>{fieldLabel(emailCodeField)}</label>
                  {fieldInput(emailCodeField)}
                </>
              )}
            </RecordSection>
            {renderSections()}
            {rawInfoField && editField(rawInfoField)}
            {notesField && editField(notesField)}
            <div class="actions">
              <button type="submit" class="primary" data-testid="save-record" disabled={busy || missingGroup}>
                保存
              </button>
              {settledPrefixButton("bottom")}
              <button type="button" onClick={cancelEdit}>
                取消
              </button>
              {(backup.current || sourceDraft.current) && <button type="button" class="danger" data-testid="discard-draft" onClick={discardDraft}>放弃并删除草稿</button>}
            </div>
          </fieldset>
        </form>
      )}

      {mode === "history" && (
        <div class="history" data-testid="history">
          <button class="small primary" data-testid="record-versions" onClick={() => openSyncCenter({ record: props.id! })}>比较与恢复版本</button>
          {history === null && <div class="muted">加载中…</div>}
          {history?.length === 0 && <div class="muted">暂无历史</div>}
          {history && history.length > 0 && (
            <button class="small" onClick={() => setShowComparisonSecrets(!showComparisonSecrets)}>
              {showComparisonSecrets ? "隐藏敏感值" : "显示敏感值"}
            </button>
          )}
          {history?.map((h) => (
            <div class="entry" data-testid="history-entry">
              <div>
                <span class="who" data-testid="history-user">{h.user || "系统"}</span> {ACTIONS[h.action] ?? h.action}{" "}
                <span class="muted">{fmtTime(h.at)}</span>
              </div>
              {h.changes.map((c) => {
                const sensitive = c.secret || fields.some((f) => isSensitiveField(f)
                  && (c.label === f.name || c.field === f.role || c.field === "field:" + f.id));
                const fmt = (v: unknown) => {
                  if (c.field === "login_status") return loginStatusLabel(v as LoginStatus);
                  if (c.field === "schedulable") return v == null ? "未知" : v ? "开启" : "关闭";
                  if (c.field === "logged_in" || c.field === "refunded") return v ? "是" : "否";
                  return v === null || v === undefined || v === "" ? "（空）" : sensitive && !showComparisonSecrets ? "••••" : String(v);
                };
                return (
                  <div class="change" data-testid="history-change">
                    {c.label}：<span class="old">{fmt(c.old)}</span> → <span class="new">{fmt(c.new)}</span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {duplicateConfirmation && (
        <Modal title="邮箱重复" onClose={() => { if (!busyRef.current) setDuplicateConfirmation(null); }} testid="duplicate-email-dialog">
          <p>{duplicateEmailMessage(duplicateConfirmation.groups)}继续保存不会覆盖这些记录。</p>
          <div class="actions">
            <button type="button" autoFocus disabled={busy} data-testid="duplicate-email-cancel" onClick={() => setDuplicateConfirmation(null)}>返回修改</button>
            <button type="button" class="primary" disabled={busy} data-testid="duplicate-email-continue"
              onClick={() => save({ force: duplicateConfirmation.force, confirmDuplicateEmail: duplicateConfirmation.username })}>继续保存</button>
          </div>
        </Modal>
      )}

      {conflict && !duplicateConfirmation && (
        <Modal title="保存冲突" onClose={() => setConflict(null)} testid="conflict-dialog">
          <p data-testid="conflict-message">
            此记录已被 {conflict.updated_by || "系统"} 修改（{fmtTime(conflict.updated_at)}）。以下是你的修改与当前版本的差异：
          </p>
          <table class="diff">
            <tbody>
              <tr>
                <td class="muted">字段</td>
                <td class="muted">你的修改</td>
                <td class="muted">当前版本</td>
              </tr>
              {conflictRows().map((r) => (
                <tr>
                  <td>{r.label}</td>
                  <td>{r.secret && !showComparisonSecrets ? "••••" : r.mine || "（空）"}</td>
                  <td>{r.secret && !showComparisonSecrets ? "••••" : r.theirs || "（空）"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div class="actions">
            <button class="primary" data-testid="conflict-overwrite" onClick={() => save({ force: true })} disabled={busy}>
              覆盖保存
            </button>
            <button
              data-testid="conflict-reload"
              onClick={async () => {
                if (!(await preserveDraft())) return;
                draftActive.current = false;
                resetImport();
                setRec(conflict);
                hydrateForm(toForm(conflict, fields));
                setConflict(null);
                setNotice("已重新加载正式记录，你的修改仍保留在草稿中。");
                setMode("view");
                void loadDrafts();
              }}
            >
              保留草稿并重新加载
            </button>
            <button class="link" data-testid="toggle-conflict-secrets" onClick={() => setShowComparisonSecrets(!showComparisonSecrets)}>
              {showComparisonSecrets ? "隐藏敏感值" : "显示敏感值"}
            </button>
          </div>
        </Modal>
      )}
    </aside>
  );
}
