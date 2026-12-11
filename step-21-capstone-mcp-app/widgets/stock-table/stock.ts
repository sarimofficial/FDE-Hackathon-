// The stock table's own logic, kept apart from React so vitest can test it.
import type { Tone } from "../shared/format";

export type StockStatus = "ok" | "low" | "out";

// One product, as show_stock returns it (its outputSchema in src/server.ts).
export interface StockRow {
  sku: string;
  name: string;
  category: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  status: StockStatus;
  supplier: string | null;
}

export interface StockTable {
  currency: string;
  rows: StockRow[];
  counts: { ok: number; low: number; out: number };
  truncated: boolean;
}

export const STATUS_TEXT: Record<StockStatus, string> = { ok: "In stock", low: "Low", out: "Out of stock" };
export const STATUS_TONE: Record<StockStatus, Tone> = { ok: "ok", low: "warn", out: "bad" };

// Which rows the person is looking at: all, the ones to reorder (low, which includes out, as show_stock's own
// filter does), or only those that are out.
export type View = "all" | "low" | "out";

export function filterRows(rows: readonly StockRow[], view: View, search: string): StockRow[] {
  const needle = search.trim().toLowerCase();
  return rows.filter((row) => {
    const inView = view === "all" || (view === "low" ? row.status !== "ok" : row.status === "out");
    const matches =
      needle === "" || row.name.toLowerCase().includes(needle) || row.sku.toLowerCase().includes(needle) || row.category.toLowerCase().includes(needle);
    return inView && matches;
  });
}

export const stockValue = (rows: readonly StockRow[]) => rows.reduce((sum, row) => sum + row.stock_value, 0);

// The chat message "Reorder these" sends: the person asks the assistant, in their own words, to open the reorder
// form. The widget never places an order itself.
export const REORDER_MESSAGE = "Open the reorder form for the items that are low or out of stock.";
