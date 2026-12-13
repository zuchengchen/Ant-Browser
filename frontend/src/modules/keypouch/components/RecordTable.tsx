/** @jsxImportSource preact */
import { siteKey } from "../desktop";
import type { ComponentChildren, JSX } from "preact";
import { useRef, useState } from "preact/hooks";

export interface TableColumn {
  key: string;
  label: string;
  width: number;
  minWidth?: number;
  sortable?: boolean;
}

interface SortProps {
  sort: string;
  order: "asc" | "desc";
  onSort: (key: string) => void;
}

export function RecordSortButton({ column, sort, order, onSort, mobile = false }: SortProps & {
  column: TableColumn;
  mobile?: boolean;
}) {
  if (column.sortable === false) return mobile ? null : <span class="record-action-heading">{column.label}</span>;
  const active = sort === column.key;
  return (
    <button type="button" class={mobile ? undefined : "sort-column"}
      data-testid={`${mobile ? "mobile-" : ""}sort-${column.key}`}
      aria-pressed={mobile ? active : undefined}
      title={`按${column.label}${active && order === "asc" ? "降序" : "升序"}排列`}
      onClick={() => onSort(column.key)}>
      <span class="sort-label">{column.label}</span>{" "}
      <span aria-hidden="true">{active ? (order === "asc" ? "▲" : "▼") : "↕"}</span>
    </button>
  );
}

const MIN_WIDTH = 48;
const MAX_WIDTH = 1200;
const KEYBOARD_STEP = 12;

function clampWidth(column: TableColumn, width: number): number {
  return Math.min(MAX_WIDTH, Math.max(column.minWidth ?? MIN_WIDTH, width));
}

function readWidths(storageKey: string): Record<string, number> {
  try {
    const entries: [string, unknown][] = Object.entries(JSON.parse(localStorage.getItem(storageKey) ?? "{}"));
    const widths = Object.fromEntries(entries.filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && Number.isFinite(entry[1])));
    if (widths.logged_in === undefined && widths.actions !== undefined) widths.logged_in = widths.actions;
    return widths;
  } catch {
    return {};
  }
}

interface ColumnDrag {
  key: string;
  pointerId: number;
  startX: number;
  startWidth: number;
  width: number;
}

export function RecordTable({ columns, userId, selectAll, children, ...sorting }: SortProps & {
  columns: TableColumn[];
  userId: number;
  selectAll?: ComponentChildren;
  children: ComponentChildren;
}) {
  const storageKey = siteKey(`keymemo-record-column-widths-${userId}`);
  const [widths, setWidths] = useState(() => readWidths(storageKey));
  const [preview, setPreview] = useState<{ key: string; width: number } | null>(null);
  const drag = useRef<ColumnDrag | null>(null);
  const sizedColumns = columns.map((column) => ({
    ...column,
    width: preview?.key === column.key ? preview.width : clampWidth(column, widths[column.key] ?? column.width),
  }));
  const tableWidth = sizedColumns.reduce((total, column) => total + column.width, 0);

  const saveWidth = (column: TableColumn, width: number) => {
    const next = { ...widths, [column.key]: width };
    setWidths(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
  };

  const startResize = (event: JSX.TargetedPointerEvent<HTMLSpanElement>, column: TableColumn) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setPreview(null);
    drag.current = {
      key: column.key,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: column.width,
      width: column.width,
    };
  };
  const moveResize = (event: JSX.TargetedPointerEvent<HTMLSpanElement>, column: TableColumn) => {
    const current = drag.current;
    if (current?.key !== column.key || current.pointerId !== event.pointerId) return;
    const width = clampWidth(column, current.startWidth + event.clientX - current.startX);
    if (current.width === width) return;
    current.width = width;
    setPreview({ key: column.key, width });
  };
  const finishResize = (event: JSX.TargetedPointerEvent<HTMLSpanElement>, column: TableColumn, commit: boolean) => {
    const current = drag.current;
    if (current?.key !== column.key || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setPreview(null);
    if (commit) {
      const width = clampWidth(column, current.startWidth + event.clientX - current.startX);
      if (width !== current.startWidth) saveWidth(column, width);
    }
  };
  const resizeWithKeyboard = (event: JSX.TargetedKeyboardEvent<HTMLSpanElement>, column: TableColumn) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = event.key === "ArrowLeft" ? -KEYBOARD_STEP : KEYBOARD_STEP;
    saveWidth(column, clampWidth(column, column.width + step));
  };

  return (
    <div class="table-wrap">
      <table class="records" style={{ width: tableWidth }}>
        <colgroup>
          {sizedColumns.map((column) => <col key={column.key} style={{ width: column.width }} />)}
        </colgroup>
        <thead>
          <tr>
            {sizedColumns.map((column) => (
              <th key={column.key} scope="col" aria-label={column.label}
                aria-sort={sorting.sort === column.key ? (sorting.order === "asc" ? "ascending" : "descending") : undefined}>
                {column.key === "logged_in" && selectAll ? (
                  <div class="record-column-heading">
                    {selectAll}
                    <RecordSortButton column={column} {...sorting} />
                  </div>
                ) : <RecordSortButton column={column} {...sorting} />}
                <span class="record-column-resize" role="separator" tabIndex={0} aria-orientation="vertical"
                  aria-label={`调整${column.label}列宽`} aria-valuenow={column.width}
                  aria-valuemin={column.minWidth ?? MIN_WIDTH} aria-valuemax={MAX_WIDTH}
                  data-testid={`resize-${column.key}`}
                  onPointerDown={(event) => startResize(event, column)}
                  onPointerMove={(event) => moveResize(event, column)}
                  onPointerUp={(event) => finishResize(event, column, true)}
                  onLostPointerCapture={(event) => finishResize(event, column, false)}
                  onKeyDown={(event) => resizeWithKeyboard(event, column)} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
