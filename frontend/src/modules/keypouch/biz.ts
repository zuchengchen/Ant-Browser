// Business rules use stable field roles; display names can be changed freely.
import type { Field, FieldValues, Group, ProfitShare, RecordItem } from "./api";

export const SETTLED_PREFIX = "已结算";

export function displayUsername({ prefix, username }: Pick<RecordItem, "prefix" | "username">): string {
  return prefix && username ? `${prefix}：${username}` : prefix || username;
}

export function loginStatusLabel(status: RecordItem["login_status"]) {
  if (status === "success") return "能登录";
  if (status === "rejected") return "不能登录";
  return "未验证";
}

// Currency shown with these number fields; 盈利 is in the same currency as the amounts.
const UNITS: Record<string, string> = { cost: "¥", sale: "¥", api_profit: "¥", official_key: "$", key_refreshed_amount: "$" };
const PROFIT_UNIT = "¥";
// Units written after the number, e.g. 额度 80%.
const SUFFIXES: Record<string, string> = { quota: "%", points: "w" };

export const SALE_ROLE = "sale";
const COST_ROLE = "cost";
export const BUYER_ROLE = "buyer";
export const PURCHASE_DATE_ROLE = "purchase_date";
export const EXPIRY_DATE_ROLE = "expiry_date";
export const SALE_DATE_ROLE = "sale_date";
export const SETTLED_ROLE = "settled";
export const API_PROFIT_ROLE = "api_profit";
export const API_SETTLED_ROLE = "api_settled";
export const SUBSCRIPTION_ROLE = "subscription";
export const EMAIL_CODE_URL_ROLE = "email_code_url";
export const OUTLOOK_PASSWORD_ROLE = "outlook_password";
export const OFFICIAL_API_KEY_ROLE = "official_api_key";
export const PAYMENT_CARD_NUMBER_ROLE = "payment_card_number";
export const BILLING_DATE_ROLE = "billing_date";
export const BILLING_INVOICE_ROLE = "billing_invoice";
export const BILLING_CARD_LAST4_ROLE = "billing_card_last4";
export const BILLING_CARD_EXPIRY_ROLE = "billing_card_expiry";
export const BILLING_CHARGED_ROLE = "billing_amount_charged";
export const BILLING_POSTAL_CODE_ROLE = "billing_postal_code";
export const isBillingRole = (role: string): boolean => role.startsWith("billing_");
export const NOTES_ROLE = "notes";
export const RAW_INFO_ROLE = "raw_info";
// OL mailbox assignment and credential import can append tokens and passwords to notes.
export function isSensitiveField(field: Field): boolean {
  return field.type === "secret" || [NOTES_ROLE, RAW_INFO_ROLE, EMAIL_CODE_URL_ROLE, BILLING_INVOICE_ROLE].includes(field.role);
}
export const DEFAULT_SUBSCRIPTION = "Pro200";
export const KEY_REMINDER_DAYS = 4;
const GRACE_PERIOD_DAYS = 14;

function roleValue(fields: Field[], values: FieldValues, role: string): string {
  const field = fields.find((f) => f.role === role && !f.archived);
  return field ? String(values[String(field.id)] ?? "").trim() : "";
}

export function keyInfoText(fields: Field[], record: RecordItem): string {
  const expiry = roleValue(fields, record.fields, EXPIRY_DATE_ROLE);
  const apiKey = roleValue(fields, record.fields, OFFICIAL_API_KEY_ROLE);
  return [
    `账号：${record.username}`,
    `到期时间：${expiry}`,
    "",
    "",
    apiKey,
  ].join("\n");
}

export function hasGracePeriod(fields: Field[], values: FieldValues): boolean {
  const subscription = roleValue(fields, values, SUBSCRIPTION_ROLE) || DEFAULT_SUBSCRIPTION;
  return ["Pro100", "Pro200", "Pro500"].includes(subscription);
}

/** Pro subscriptions allow 14 calendar days after expiry, calculated independently of local time. */
export function graceDeadline(fields: Field[], values: FieldValues): string {
  if (!hasGracePeriod(fields, values)) return "";
  const expiry = roleValue(fields, values, EXPIRY_DATE_ROLE);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return "";
  const deadline = new Date(`${expiry}T00:00:00Z`);
  if (!Number.isFinite(deadline.getTime()) || deadline.toISOString().slice(0, 10) !== expiry) return "";
  deadline.setUTCDate(deadline.getUTCDate() + GRACE_PERIOD_DAYS);
  return deadline.getUTCFullYear() <= 9999 ? deadline.toISOString().slice(0, 10) : "";
}

function saleMonthDay(date: string, dayFormat: "numeric" | "2-digit"): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return "";
  const day = dayFormat === "numeric" ? Number(match[2]) : match[2];
  return `${Number(match[1])}.${day}`;
}

/** Compact sale description. Points are entered in units of ten thousand. */
export function saleInfoText(fields: Field[], values: FieldValues): string {
  const value = (role: string) => roleValue(fields, values, role);
  const subscription = value(SUBSCRIPTION_ROLE) || DEFAULT_SUBSCRIPTION;
  const expiry = saleMonthDay(value(EXPIRY_DATE_ROLE), "2-digit");
  const deadline = saleMonthDay(graceDeadline(fields, values), "numeric");
  const grace = deadline ? `（另有${GRACE_PERIOD_DAYS}天宽限期，可正常使用到${deadline}）` : "";
  const expiryText = expiry ? `${expiry}到期${grace}` : "";
  const resources = [["quota", "额度"], ["reset_cards", "卡"], ["points", "w积分"]]
    .map(([role, suffix]) => {
      const raw = value(role);
      const amount = Number(raw);
      if (amount === 0 || !Number.isFinite(amount)) return "";
      const text = role === "points" ? amount.toFixed(1) : raw;
      // Preserve small nonzero point balances that would round to 0.0w.
      return `${Number(text) === 0 ? raw : text}${suffix}`;
    })
    .filter(Boolean)
    .join("+");
  return [subscription, value("intelligence"), resources, expiryText].filter(Boolean).join("，");
}

export const DELETED_GROUP = "已删除";

const groupNameCollator = new Intl.Collator("zh-CN-u-co-pinyin", { numeric: true, sensitivity: "base" });

export function compareGroupNames(a: string, b: string): number {
  return groupNameCollator.compare(a, b);
}

export function recordGroupChoices(groups: Group[]) {
  const deleted = { id: "deleted" as const, name: DELETED_GROUP, count: groups.reduce((count, group) => count + group.deleted_count, 0) };
  return [...groups, deleted].sort((a, b) => compareGroupNames(a.name, b.name));
}

export function recordGroupName(record: RecordItem, groups: Group[]): string {
  if (record.deleted_at) return DELETED_GROUP;
  return groups.find((g) => g.id === record.group_id)?.name ?? `#${record.group_id}`;
}

// A filled sale amount, including zero, is filed under SOLD_GROUP on save.
export const SOLD_GROUP = "已出售";
export function isSold(fields: Field[], values: Record<string, string | number>): boolean {
  const f = numberField(fields, SALE_ROLE);
  const v = f ? values[String(f.id)] : undefined;
  return v !== undefined && String(v).trim() !== "" && Number.isFinite(Number(v));
}

// Profit is split equally between the two partners.
const BUYER_SHARE = 0.5;

export function money(unit: string, n: number, decimals?: number): string {
  const s = Math.abs(n).toLocaleString("zh-CN", { minimumFractionDigits: decimals ?? 0, maximumFractionDigits: decimals ?? 2 });
  return (n < 0 ? "-" : "") + unit + s;
}

/** Display string for a field value: currency/percent fields get their unit, empty values give "". */
export function fmtValue(f: Field, v: string | number | undefined): string {
  if (f.role === "key_refreshed" && !v) return "否";
  if (f.role === API_PROFIT_ROLE) return fmtProfit(round1(Number(v || 0)));
  if (v === undefined || v === "") return "";
  if (f.type !== "number" || Number.isNaN(Number(v))) return String(v);
  if (f.role === "points") return `${Number(v).toFixed(1)}w`;
  if (UNITS[f.role]) return money(UNITS[f.role], Number(v));
  return SUFFIXES[f.role] ? `${v}${SUFFIXES[f.role]}` : String(v);
}

export function fieldValueClass(f: Field, v: string | number | undefined): string {
  if (f.role === "intelligence" && f.type === "select") {
    if (v === "降智") return "intelligence-degraded";
    if (v === "不降智") return "intelligence-healthy";
  }
  if (f.role === SUBSCRIPTION_ROLE && f.type === "select" && typeof v === "string" && v.trim().toLowerCase() === "pro500") return "pro500";
  return isSettlementRole(f.role) && f.type === "select" && v === "是" ? "ok" : "";
}

export const isSettlementRole = (role: string) => role === SETTLED_ROLE || role === API_SETTLED_ROLE;

/** Field label with its unit, e.g. 收购金额（¥）. */
export function fieldLabel(f: Field): string {
  const unit = UNITS[f.role] ?? SUFFIXES[f.role];
  return unit && f.type === "number" ? `${f.name}（${unit}）` : f.name;
}

/** Active number field with the given stable role. */
export function numberField(fields: Field[], role: string): Field | undefined {
  return fields.find((f) => f.role === role && f.type === "number" && !f.archived);
}

function accountProfit(sale: number | null, cost: number): number | null {
  if (sale === null) return null;
  const p = sale - cost;
  if (!Number.isFinite(p)) return null;
  // Compensate for subtraction noise at half-tenth boundaries (e.g. 100.25 - 100.2).
  const epsilon = Number.EPSILON * Math.max(1, Math.abs(sale), Math.abs(cost));
  const rounded = round1(p + (p < 0 ? -epsilon : epsilon));
  return Number.isFinite(rounded) ? rounded : null;
}

export function recordProfits(fields: Field[], values: FieldValues) {
  const val = (role: string) => {
    const f = numberField(fields, role);
    const v = f && values[f.id];
    return v === undefined || v === "" ? null : Number(v);
  };
  const account = accountProfit(val(SALE_ROLE), val(COST_ROLE) ?? 0);
  const api = round1(val(API_PROFIT_ROLE) ?? 0);
  const total = account === null && api === 0 ? null : round1((account ?? 0) + api);
  return { account, api, total };
}

export function fmtProfit(p: number | null): string {
  return p === null ? "" : money(PROFIT_UNIT, p, 1);
}

/** CSS class for a profit amount: red for gains, green for losses (A-share convention); none when unknown. */
export function profitClass(p: number | null): string {
  return p === null ? "" : p < 0 ? "loss" : "gain";
}

const round1 = (n: number) => Math.sign(n) * Math.round(Math.abs(n) * 10) / 10;

/** The other partner, or null unless there are exactly two partners and buyer is one of them. */
function otherPartner(buyer: string, partners: string[]): string | null {
  return partners.length === 2 && partners.includes(buyer) ? partners.find((u) => u !== buyer)! : null;
}

/** One record's split as [[buyer, amount], [other, amount]], or null if it can't be split. */
export function split(p: number | null, buyer: string, partners: string[]): [string, number][] | null {
  const other = otherPartner(buyer, partners);
  if (p === null || other === null) return null;
  const tenths = Math.round(round1(p) * 10);
  const mine = Math.sign(tenths) * Math.round(Math.abs(tenths) * BUYER_SHARE);
  return [
    [buyer, mine / 10],
    [other, (tenths - mine) / 10], // remainder, so the shares add up to the rounded profit
  ];
}

/** Each partner's share of profit totals keyed by buyer; profit with no valid buyer goes to unsplit. */
export function splitTotals(byBuyer: Record<string, number>, partners: string[], byBuyerShares: Record<string, ProfitShare>): { shares: [string, number][]; unsplit: number } {
  const acc = new Map<string, number>();
  let unsplit = 0;
  for (const [buyer, p] of Object.entries(byBuyer)) {
    const other = otherPartner(buyer, partners);
    const s = byBuyerShares[buyer];
    if (other === null || !s) unsplit += p;
    else {
      acc.set(buyer, (acc.get(buyer) ?? 0) + s.buyer);
      acc.set(other, (acc.get(other) ?? 0) + s.other);
    }
  }
  return { shares: partners.filter((u) => acc.has(u)).map((u) => [u, round1(acc.get(u)!)]), unsplit: round1(unsplit) };
}

export function fmtShares(shares: [string, number][]): string {
  return shares.map(([u, amt]) => `${u} ${money(PROFIT_UNIT, amt, 1)}`).join(" · ");
}

export function keyReminderDate(fields: Field[], values: FieldValues, now = new Date()): string {
  if (!["Pro100", "Pro200", "Pro500"].includes(roleValue(fields, values, SUBSCRIPTION_ROLE))) return "";
  if (roleValue(fields, values, "key_refreshed") === "是") return "";
  const expiry = roleValue(fields, values, EXPIRY_DATE_ROLE);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return "";
  const date = new Date(`${expiry}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== expiry) return "";
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const days = (date.getTime() - today) / 86400000;
  return days >= 0 && days <= KEY_REMINDER_DAYS ? expiry : "";
}
