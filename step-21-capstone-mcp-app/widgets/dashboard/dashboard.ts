// The inventory dashboard's own logic, kept apart from React so vitest can test it.
//
// show_inventory_dashboard's structuredContent (src/server.ts). Mirrored here, not imported: the widget is built for
// the browser and must not pull in the Worker's code. test/widgets.test.ts checks a real result against these
// helpers, so a change on one side that breaks the other fails the tests.
import type { StockRow } from "../stock-table/stock";
import { dayLabel, type Bar, type DayPair, type Tone } from "../shared/format";

export interface Kpis {
  products: number;
  stock_value: number;
  low: number;
  out_of_stock: number;
  open_pos: number;
  open_po_value: number;
  awaiting_approval: number;
}

export interface Dashboard {
  currency: string;
  days: number;
  kpis: Kpis;
  daily: { day: string; sold: number; received: number }[];
  top_sellers: { sku: string; name: string; sold: number }[];
  reorder: StockRow[];
}

// The periods the buttons offer (the tool takes 7 to 90 days).
export const PERIODS = [7, 30, 90] as const;

export function dailyPairs(daily: Dashboard["daily"]): DayPair[] {
  return daily.map((day) => ({ label: dayLabel(day.day), first: day.sold, second: day.received }));
}

export function sellerBars(top: Dashboard["top_sellers"]): Bar[] {
  return top.map((seller) => ({ label: seller.name, value: seller.sold, detail: seller.sku }));
}

export function periodTotals(daily: Dashboard["daily"]): { sold: number; received: number } {
  return daily.reduce((sum, day) => ({ sold: sum.sold + day.sold, received: sum.received + day.received }), { sold: 0, received: 0 });
}

// A headline number is a warning only when it asks for action: something out or low, an order waiting.
export const toneOf = (count: number, tone: Tone): Tone | undefined => (count > 0 ? tone : undefined);
