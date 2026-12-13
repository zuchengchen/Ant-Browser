/** @jsxImportSource preact */
import { useState } from "preact/hooks";
import { siteKey } from "../desktop";

function validCount(value: string): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function savedCount(key: string): string {
  try {
    const saved = localStorage.getItem(key);
    if (saved && validCount(saved)) return saved;
  } catch {}
  return "10";
}

export function QuickPick({ userId, disabled, onPick }: {
  userId: number;
  disabled: boolean;
  onPick: (count: number) => void;
}) {
  const key = siteKey(`keymemo-record-quick-pick-${userId}`);
  const [value, setValue] = useState(() => savedCount(key));
  const valid = validCount(value);
  const save = (text: string) => {
    setValue(text);
    if (validCount(text)) {
      try { localStorage.setItem(key, String(Number(text))); } catch {}
    }
  };
  return (
    <form class="quick-pick" onSubmit={(event) => {
      event.preventDefault();
      if (valid && !disabled) onPick(Number(value));
    }}>
      <button type="submit" data-testid="pick-first-records" disabled={disabled || !valid}
        aria-label={valid ? `选中前 ${Number(value)} 条` : "选中前若干条"}>
        选中前
      </button>
      <label>
        <input type="number" min="1" step="1" inputMode="numeric" required
          data-testid="pick-first-count" aria-label="快速选中条数" aria-invalid={!valid}
          title="请输入正整数，按回车选中" value={value}
          onInput={(event) => save(event.currentTarget.value)} />
        条
      </label>
    </form>
  );
}
