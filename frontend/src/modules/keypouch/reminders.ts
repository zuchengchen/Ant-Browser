import { useEffect, useState } from "preact/hooks";
import { api, errMsg, type Field, type RecordItem } from "./api";
import { EXPIRY_DATE_ROLE, KEY_REMINDER_DAYS, keyReminderDate, SUBSCRIPTION_ROLE } from "./biz";

export type KeyReminder = { record: Pick<RecordItem, "id" | "username" | "prefix">; date: string };

export function localReminderDay(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

function readWithRetry<T>(read: (cancelled: () => boolean) => Promise<T>, publish: (result: T) => void, fail: (error: string) => void) {
  let cancelled = false;
  let timer: number | undefined;
  const run = async () => {
    try {
      const result = await read(() => cancelled);
      if (!cancelled) publish(result);
    } catch (e) {
      if (cancelled) return;
      fail(errMsg(e));
      timer = window.setTimeout(run, 15000);
    }
  };
  void run();
  return () => { cancelled = true; window.clearTimeout(timer); };
}

export function useKeyFieldsAndReminders(rev: { records: number; fields: number }, day: number, limit: number) {
  const [schema, setSchema] = useState({ fields: [] as Field[], revision: -1 });
  const [reminders, setReminders] = useState<KeyReminder[]>([]);
  const [reminderError, setReminderError] = useState("");
  useEffect(() => readWithRetry(
    () => api.fields(),
    (fields) => setSchema({ fields, revision: rev.fields }),
    (message) => setReminderError("字段加载失败：" + message),
  ), [rev.fields]);
  useEffect(() => {
    // A sync can invalidate both records and fields together. Wait for the
    // matching schema before querying the native expiry_date role.
    if (schema.revision !== rev.fields) return;
    return readWithRetry(
      (cancelled) => loadKeyReminders(schema.fields, day, limit, cancelled),
      (items) => { setReminders(items); setReminderError(""); },
      (message) => setReminderError("提醒加载失败：" + message),
    );
  }, [rev.records, rev.fields, schema, day, limit]);
  return { fields: schema.fields, fieldsLoaded: schema.revision >= 0, reminders, reminderError };
}

export async function loadKeyReminders(fields: Field[], day: number, limit: number, cancelled: () => boolean) {
  const reminders: KeyReminder[] = [];
  const expiry = fields.find((f) => f.role === EXPIRY_DATE_ROLE && !f.archived);
  if (!expiry || !fields.some((f) => f.role === SUBSCRIPTION_ROLE && !f.archived)) return reminders;

  // Use local calendar dates even when the interval crosses a daylight saving change.
  const today = new Date(day);
  const date = (offset: number) => new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() + offset))
    .toISOString().slice(0, 10);
  // The native date filter requires a date field. Older schemas may also lack key_refreshed.
  const range = expiry.type === "date" ? { expiry_from: date(0), expiry_to: date(KEY_REMINDER_DAYS) } : {};
  let offset = 0;
  while (!cancelled()) {
    const page = await api.records({ ...range, offset, limit, sort: "created_at", order: "asc" });
    if (cancelled()) return [];
    for (const { id, username, prefix, fields: values } of page.items) {
      const due = keyReminderDate(fields, values, today);
      if (due) reminders.push({ record: { id, username, prefix }, date: due });
    }
    offset += page.items.length;
    if (!page.items.length || offset >= page.total) break;
  }
  return reminders.sort((a, b) => a.date.localeCompare(b.date) || a.record.id - b.record.id);
}
