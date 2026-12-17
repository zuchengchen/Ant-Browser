// The native bridge owns authentication, remote requests and the encrypted replica.
import { desktop } from "./desktop";

export interface User {
  id: number;
  username: string;
  totp_enabled: boolean;
  disabled: boolean;
  created_at: string;
  must_change_password: boolean;
}

export interface Group {
  id: number;
  name: string;
  sort: number;
  count: number;
  deleted_count: number;
}

export type FieldType = "text" | "textarea" | "number" | "date" | "select" | "secret";

export interface Field {
  id: number;
  name: string;
  type: FieldType;
  options: string[];
  sort: number;
  hidden: boolean;
  archived: boolean;
  role: string;
}

export interface ProfitPartner { id: number; username: string; disabled: boolean }
export interface BusinessRole { key: string; label: string; types: FieldType[] }
export interface BusinessSettings { partners: ProfitPartner[]; roles: BusinessRole[] }

export type FieldValues = Record<string, string | number>;

export interface APITestResult {
  field_id: number;
  status: "available" | "invalid_key" | "permission_denied" | "quota_exceeded" | "rate_limited" | "network_error" | "provider_error";
  tested_at: string;
}

export interface APITestReceipt extends APITestResult {
  proof: string;
}

export const LOGIN_STATUSES = ["unverified", "success", "rejected"] as const;
export type LoginStatus = (typeof LOGIN_STATUSES)[number];

export interface RecordItem {
  id: number;
  group_id: number;
  prefix: string;
  username: string;
  has_password: boolean;
  has_totp: boolean;
  has_api_key: boolean;
  outlook_mailbox_used?: boolean;
  outlook_mailbox_email?: string;
  login_status: LoginStatus;
  logged_in: boolean;
  refunded: boolean;
  schedulable: boolean;
  schedulable_known: boolean;
  password?: string;
  totp_secret?: string;
  totp_invalid?: boolean;
  fields: FieldValues;
  api_test?: APITestResult;
  version: number;
  created_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface DuplicateEmailGroup {
  name: string;
  count: number;
  deleted?: boolean;
}

export interface OutlookMailboxStock {
  available: number;
  used: number;
  page_size: number;
  items: { id: number; email: string; used: boolean }[];
}

export type OutlookMailboxBatchTarget = { group_id: number } | { deleted_group: true } | { ids: number[]; deleted: boolean };

export interface DraftForm {
  group_id: number;
  deleted?: boolean;
  prefix?: string;
  username: string;
  password: string;
  totp_secret: string;
  fields: Record<string, string>;
  manual_login_status?: LoginStatus;
  api_test_receipt?: APITestReceipt;
}

export interface DraftContent {
  base_version: number | null;
  form: DraftForm;
  import_text: string;
  pending_import_notes: string | null;
}

export interface DraftInput extends DraftContent {
  record_id: number | null;
  revision: number;
}

export interface DraftSummary {
  id: string;
  record_id: number | null;
  base_version: number | null;
  prefix: string;
  username: string;
  group_id: number;
  revision: number;
  updated_at: string;
}

export interface RecordDraft extends DraftInput {
  id: string;
  updated_at: string;
}

export interface AntDevice { device_id: string; label: string; fingerprint: string }
export interface AntOpenRecord { record_id: number; valid_for_ms: number }
export interface AntPairing extends AntDevice { pair_id: string; expires_at: number; confirmed: boolean }
export interface AntInstanceTicket {
  ticket: string; device_id: string; status: "pending" | "claimed" | "opened" | "failed" | "expired" | "invalidated";
  reason?: string; expires_at: number; credential_sync?: boolean; credential_status?: "synced" | "failed";
  gpt_login?: "requested" | "started" | "failed";
  runtime?: { state: "open" | "closed"; valid_for_ms: number };
}

export interface GPTPluginGrant { id: string; created_at: number }
export interface GPTPluginGrants { items: GPTPluginGrant[] }

export interface Change {
  field: string;
  label: string;
  old: unknown;
  new: unknown;
  secret?: boolean;
}

export interface HistoryEntry {
  id: number;
  action: string;
  user: string;
  at: string;
  changes: Change[];
}

export interface BackupResult {
  at: string;
  ok: boolean;
  error: string;
  pushed: boolean;
  file: string;
}

export interface ProfitShare {
  buyer: number;
  other: number;
}

export interface ProfitStats {
  count: number;
  sum: number;
  account_sum: number;
  api_sum: number;
  by_buyer: Record<string, number>;
  by_buyer_shares: Record<string, ProfitShare>;
}

export interface ChangeEvent {
  kind: "record" | "group" | "field" | "user" | "business" | "record_info_batch" | "outlook_mailbox";
  action: string;
  id: number;
  by?: string;
}

export interface RecordInfoProgress {
  started_at?: string;
  running: boolean;
  total: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: Record<string, unknown>,
  ) {
    super(message);
  }
}

let csrf = "";
let sessionGeneration = 0;
let sessionUserId: number | null = null;
let onUnauthorized: () => void = () => {};

export const DRAFT_SESSION_EVENT = "keymemo-draft-session";

export function setCsrf(token: string, userId?: number) {
  sessionGeneration++;
  csrf = token;
  sessionUserId = userId ?? null;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DRAFT_SESSION_EVENT));
}

export function draftSession(): { userId: number | null; csrf: string } {
  return { userId: sessionUserId, csrf };
}

export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

interface RequestOptions {
  signal?: AbortSignal;
  keepalive?: boolean;
  csrf?: string;
  suppressUnauthorized?: boolean;
}

async function request<T>(method: string, path: string, body?: unknown, raw = false, options: RequestOptions = {}): Promise<T> {
  const generation = sessionGeneration;
  if (options.signal?.aborted || (options.csrf && csrf !== options.csrf)) {
    throw new DOMException("会话已切换或请求已取消", "AbortError");
  }
  const resp = await desktop().KeyDesktopRequest(method, path, body === undefined ? "" : JSON.stringify(body));
  if (options.signal?.aborted || sessionGeneration !== generation) {
    throw new DOMException("会话已切换或请求已取消", "AbortError");
  }
  if (resp.status >= 200 && resp.status < 300) {
    if (raw) return resp.body as T;
    if (resp.status === 204) return undefined as T;
    try {
      return JSON.parse(resp.body) as T;
    } catch {
      throw new Error("本地服务响应不完整，请重试。");
    }
  }
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(resp.body) ?? {};
  } catch {
    // Avoid echoing raw responses into errors or logs.
  }
  const code = typeof data.error === "string" ? data.error : "http_" + resp.status;
  const msg = typeof data.message === "string" ? data.message : `请求失败（${resp.status}）`;
  if (resp.status === 401 && code === "unauthorized" && !options.suppressUnauthorized) onUnauthorized();
  throw new ApiError(resp.status, code, msg, data);
}

function deletedQuery(deleted: boolean): string {
  return deleted ? "?deleted=1" : "";
}

function groupRefreshPath(group: number | "deleted"): string {
  return "/api/records/refresh-info?" + (group === "deleted" ? "deleted=1" : `group=${group}`);
}

export const api = {
  version: () => request<{ version: string }>("GET", "/api/version"),
  login: (username: string, password: string, totp?: string) =>
    request<{ user: User; csrf: string; ant_enabled: boolean }>("POST", "/api/login", { username, password, totp }),
  session: () => request<{ user: User; csrf: string; ant_enabled: boolean }>("GET", "/api/session"),
  logout: () => request<void>("POST", "/api/logout"),
  changePassword: (old_password: string, new_password: string) =>
    request<void>("POST", "/api/me/password", { old_password, new_password }),
  totpSetup: () => request<{ secret: string; otpauth_url: string }>("POST", "/api/me/totp/setup"),
  totpEnable: (code: string) => request<void>("POST", "/api/me/totp/enable", { code }),
  totpDisable: (password: string) => request<void>("POST", "/api/me/totp/disable", { password }),

  antDevices: () => request<AntDevice[]>("GET", "/api/ant/devices"),
  antOpenRecords: (device: string, signal: AbortSignal) => request<AntOpenRecord[]>("GET", `/api/ant/devices/${encodeURIComponent(device)}/open-records`, undefined, false, { signal }),
  antPair: () => request<AntPairing>("POST", "/api/ant/pairings", {}),
  antPairing: (id: string) => request<AntPairing>("GET", `/api/ant/pairings/${encodeURIComponent(id)}`),
  antConfirm: (pair: AntPairing) => request<AntDevice>("POST", `/api/ant/pairings/${encodeURIComponent(pair.pair_id)}/confirm`, { fingerprint: pair.fingerprint }),
  antRevoke: (id: string) => request<void>("DELETE", `/api/ant/devices/${encodeURIComponent(id)}`),
  antCreateOpenInstance: (id: number, device_id: string, loginGPT: boolean, signal?: AbortSignal) => request<AntInstanceTicket>(
    "POST", `/api/records/${id}/ant-instance-opens`, { device_id, credential_sync: true, ...(loginGPT && { login_gpt: true }) }, false, { signal },
  ),
  antInstanceOpen: (id: number, device: string, signal?: AbortSignal) => request<{ instance: AntInstanceTicket | null }>("GET", `/api/records/${id}/ant-instance-opens?device_id=${encodeURIComponent(device)}`, undefined, false, { signal }),

  users: () => request<User[]>("GET", "/api/users"),
  setUserDisabled: (id: number, disabled: boolean) => request<User>("PATCH", `/api/users/${id}`, { disabled }),
  resetUserPassword: (id: number, password: string) =>
    request<void>("POST", `/api/users/${id}/password`, { password }),

  groups: () => request<Group[]>("GET", "/api/groups"),
  createGroup: (name: string) => request<Group>("POST", "/api/groups", { name }),
  updateGroup: (id: number, patch: { name?: string; sort?: number }) =>
    request<Group>("PATCH", `/api/groups/${id}`, patch),
  deleteGroup: (id: number) => request<void>("DELETE", `/api/groups/${id}`),

  fields: (archived = false) => request<Field[]>("GET", "/api/fields" + (archived ? "?archived=1" : "")),
  business: () => request<BusinessSettings>("GET", "/api/business"),
  setProfitPartners: (partner_ids: number[]) => request<BusinessSettings>("PUT", "/api/business", { partner_ids }),
  createField: (name: string, type: FieldType, options: string[]) =>
    request<Field>("POST", "/api/fields", { name, type, options }),
  updateField: (id: number, patch: Partial<Pick<Field, "name" | "options" | "sort" | "hidden" | "archived" | "role">>) =>
    request<Field>("PATCH", `/api/fields/${id}`, patch),

  records: (params: Record<string, string | number | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
    return request<{ total: number; items: RecordItem[] }>("GET", "/api/records?" + q.toString());
  },
  recordsProfit: (params: Record<string, string | number | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
    return request<ProfitStats>("GET", "/api/records/profit?" + q.toString());
  },
  moveRecords: (ids: number[], groupId: number | undefined, deleted?: boolean) =>
    request<{ moved: number[] }>("POST", "/api/records/move", { ids, group_id: groupId, deleted }),
  record: (id: number) => request<RecordItem>("GET", `/api/records/${id}`),
  setRecordLoggedIn: (id: number, version: number, loggedIn: boolean) =>
    request<RecordItem>("PATCH", `/api/records/${id}/logged-in`, { version, logged_in: loggedIn }),
  setRecordRefunded: (id: number, version: number, refunded: boolean) =>
    request<RecordItem>("PATCH", `/api/records/${id}/refunded`, { version, refunded }),
  setRecordSchedulable: (id: number, version: number, schedulable: boolean) =>
    request<RecordItem>("PATCH", `/api/records/${id}/schedulable`, { version, schedulable }),
  refreshRecordInfo: (id: number, version: number, deleted: boolean) =>
    request<{ updated: string[]; unavailable: string[]; unbound: string[] }>("POST", `/api/records/${id}/refresh-info${deletedQuery(deleted)}`, { version }),
  startRecordInfoBatch: (group: number | "deleted") => request<RecordInfoProgress>("POST", groupRefreshPath(group)),
  recordInfoBatchStatus: (group: number | "deleted") => request<RecordInfoProgress>("GET", groupRefreshPath(group)),
  gptPluginGrants: (recordId: number, signal: AbortSignal) =>
    request<GPTPluginGrants>("GET", `/api/records/${recordId}/gpt-plugin-grants`, undefined, false, { signal }),
  authorizeGPTPlugin: (recordId: number, code: string, signal: AbortSignal) =>
    request<GPTPluginGrants>("POST", `/api/records/${recordId}/gpt-plugin-grants`, { code }, false, { signal }),
  revokeGPTPlugin: (recordId: number, id: string, signal: AbortSignal) =>
    request<GPTPluginGrants>("DELETE", `/api/records/${recordId}/gpt-plugin-grants`, { id }, false, { signal }),
  testRecordAPI: (id: number, field_id: number, version: number, deleted: boolean) =>
    request<APITestResult>("POST", `/api/records/${id}/api-test${deletedQuery(deleted)}`, { field_id, version }),
  testInputAPI: (id: number | null, field_id: number, key: string, deleted: boolean) =>
    request<APITestReceipt>("POST", id === null ? "/api/records/api-test" : `/api/records/${id}/api-test${deletedQuery(deleted)}`, { field_id, key }),
  checkRecordEmail: (username: string, excludeId: number | null, signal: AbortSignal) =>
    request<{ groups: DuplicateEmailGroup[] }>("POST", "/api/records/check-email",
      { username, exclude_id: excludeId ?? undefined }, false, { signal, suppressUnauthorized: true }),
  createRecord: (body: RecordInput) => request<RecordItem>("POST", "/api/records", body),
  importRecords: (groupId: number, text: string, fields: FieldValues) =>
    request<{ created: number[]; skipped: number }>("POST", "/api/records/import", { group_id: groupId, text, fields }),
  outlookMailboxes: (offset: number) => request<OutlookMailboxStock>("GET", `/api/outlook-mailboxes?offset=${offset}`),
  importOutlookMailboxes: (text: string) => request<{ added: number; duplicates: number }>("POST", "/api/outlook-mailboxes", { text }),
  useOutlookMailbox: (recordId: number) => request<RecordItem>("POST", `/api/records/${recordId}/outlook-mailbox`),
  useOutlookMailboxes: (target: OutlookMailboxBatchTarget) =>
    request<{ assigned: number; already_used: number; shortage: number }>("POST", "/api/records/outlook-mailboxes", target),
  updateRecord: (id: number, body: RecordInput & { version: number; force?: boolean }) =>
    request<RecordItem>("PUT", `/api/records/${id}`, body),
  appendSettledPrefix: (id: number) => request<RecordItem>("POST", `/api/records/${id}/settled-prefix`),
  deleteRecord: (id: number) => request<void>("DELETE", `/api/records/${id}`),
  restoreRecord: (id: number) => request<RecordItem>("POST", `/api/records/${id}/restore`),
  history: (id: number) => request<HistoryEntry[]>("GET", `/api/records/${id}/history`),

  drafts: (recordId?: number | null) => request<DraftSummary[]>("GET", "/api/drafts" + (recordId === undefined ? "" : `?record_id=${recordId}`), undefined, false, { suppressUnauthorized: true }),
  draft: (id: string) => request<RecordDraft>("GET", `/api/drafts/${encodeURIComponent(id)}`, undefined, false, { suppressUnauthorized: true }),
  saveDraft: (id: string, body: DraftInput, keepalive = false, token?: string) =>
    request<RecordDraft>("PUT", `/api/drafts/${encodeURIComponent(id)}`, body, false, { keepalive, csrf: token, suppressUnauthorized: true }),
  deleteDraft: (id: string, revision?: number, token?: string) =>
    request<void>("DELETE", `/api/drafts/${encodeURIComponent(id)}` + (revision === undefined ? "" : `?revision=${revision}`), undefined, false, { csrf: token, suppressUnauthorized: true }),

  exportCsv: (password: string, deleted: boolean) => request<string>("POST", `/api/export${deletedQuery(deleted)}`, { password }, true),
  status: () => request<{ version: string; last_backup: BackupResult | null }>("GET", "/api/status"),
};

export interface RecordInput {
  group_id: number;
  deleted?: boolean;
  prefix?: string;
  username: string;
  password: string;
  totp_secret: string;
  fields: FieldValues;
  allow_duplicate_email?: boolean;
  manual_login_status?: LoginStatus;
  api_test_receipt?: APITestReceipt;
}

export function fmtTime(s: string | null | undefined, seconds = false): string {
  if (!s) return "";
  const d = new Date(s);
  if (isNaN(d.getTime())) return s;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}${seconds ? ":" + p(d.getSeconds()) : ""}`;
}

export function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
