import type { DraftForm, Field, FieldValues, RecordInput } from "./api";
import { API_PROFIT_ROLE, API_SETTLED_ROLE, BUYER_ROLE, isBillingRole, OFFICIAL_API_KEY_ROLE, PURCHASE_DATE_ROLE, SALE_DATE_ROLE, SETTLED_ROLE } from "./biz";

export type RecordForm = DraftForm & { prefix: string };

/** A partial YYYY-MM- from a date picker does not count as a saved value. */
export function isFullDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function toRecordInput(form: RecordForm, fieldDefs: Field[]): RecordInput {
  const dates = new Set(fieldDefs.filter((f) => f.type === "date").map((f) => String(f.id)));
  const fields: FieldValues = {};
  for (const [key, value] of Object.entries(form.fields)) {
    if (value !== "" && (!dates.has(key) || isFullDate(value))) fields[key] = value;
  }
  const input: RecordInput = {
    group_id: form.group_id, deleted: form.deleted, prefix: form.prefix, username: form.username,
    password: form.password, totp_secret: form.totp_secret, fields, manual_login_status: form.manual_login_status,
  };
  const receipt = form.api_test_receipt;
  if (receipt && fieldDefs.some((field) => field.id === receipt.field_id && field.role === OFFICIAL_API_KEY_ROLE && !field.archived)) {
    input.api_test_receipt = receipt;
  }
  return input;
}

// Use the browser's local calendar date, including around UTC midnight.
export function today(): string {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function presets(me: string): Record<string, string> {
  return {
    key_refreshed: "否", intelligence: "不降智", purchase_channel: "QQ", sale_channel: "QQ", [BUYER_ROLE]: me,
    [SETTLED_ROLE]: "否", [API_PROFIT_ROLE]: "0", [API_SETTLED_ROLE]: "否",
    cost: "0", reset_cards: "0", points: "0", official_key: "0", quota: "100",
  };
}

// Use stable roles for presets. Sale and billing dates stay empty until explicitly picked.
export function newRecordForm(groupId: number, deleted: boolean, fields: Field[], me: string): RecordForm {
  const defaults = presets(me);
  const date = today();
  const values: Record<string, string> = {};
  for (const f of fields) {
    if (f.archived || f.role === SALE_DATE_ROLE || isBillingRole(f.role)) continue;
    const value = f.type === "date" ? (f.role === PURCHASE_DATE_ROLE ? date : date.slice(0, 8)) : defaults[f.role];
    if (value === undefined) continue;
    if (f.type === "select" && !f.options.includes(value)) continue;
    values[String(f.id)] = value;
  }
  return { group_id: groupId, deleted: deleted || undefined, prefix: "", username: "", password: "", totp_secret: "", fields: values };
}
