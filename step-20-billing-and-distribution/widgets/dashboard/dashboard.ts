// The Dashboard's plain logic, kept apart from React so vitest can test it.
//
// show_dashboard's structuredContent (src/dashboard.ts, PanelData). Mirrored here, not imported: the widget is
// built for the browser and must not pull in the Worker's code. test/widgets.test.ts checks a real result against
// these helpers, so a change on one side that breaks the other fails the tests.
import { monthLabel, plural, type Bar } from "../shared/chart";

type Cell = string | number | boolean | null;
export interface Kpis {
  orders: number;
  revenue: number;
  average_order_value: number;
  customers: number;
}

export type Panel =
  | { kind: "kpis"; title: string; current: Kpis; previous: Kpis; previous_from: string; previous_to: string }
  | { kind: "trend"; title: string; months: { month: string; orders: number; revenue: number; partial: boolean }[]; forecast: { month: string; revenue: number }[]; forecast_note: string | null }
  | { kind: "ranking"; title: string; by: string; rows: { label: string; detail: string; value: number }[] }
  | { kind: "orders"; title: string; orders: Record<string, Cell>[] }
  | { kind: "quiet_customers"; title: string; customers: Record<string, Cell>[] }
  | { kind: "draft"; title: string; draft: { customer_email: string | null; order_date: string | null; items: { product: string; quantity: number }[] } | null }
  | { kind: "imports"; title: string; latest: { status: string; total_rows: number; rows_created: number; rows_failed: number; rows_waiting: number; started_at: string; finished: boolean } | null }
  | { kind: "reports"; title: string; latest: { period: string; status: string; finished: boolean; started_at: string; stopped_reason: string | null; totals: { orders: number; revenue: number; average_order_value: number } | null } | null };

export interface Dashboard {
  title: string;
  from: string;
  to: string;
  previous_from: string;
  previous_to: string;
  currency: string;
  panels: Panel[];
}

// The kinds this widget can draw. A panel of any other kind (a newer server) is skipped with a note, never guessed at.
export const KNOWN_KINDS = new Set(["kpis", "trend", "ranking", "orders", "quiet_customers", "draft", "imports", "reports"]);

// The four headline numbers, in the order the cards show them.
export function kpiCards(panel: Extract<Panel, { kind: "kpis" }>, currency: string) {
  const amount = (value: number) => `${currency} ${Math.round(value).toLocaleString("en-US")}`;
  return [
    { label: "Revenue", value: amount(panel.current.revenue), now: panel.current.revenue, before: panel.previous.revenue },
    { label: "Orders", value: String(panel.current.orders), now: panel.current.orders, before: panel.previous.orders },
    { label: "Average order", value: amount(panel.current.average_order_value), now: panel.current.average_order_value, before: panel.previous.average_order_value },
    { label: "Customers", value: String(panel.current.customers), now: panel.current.customers, before: panel.previous.customers },
  ];
}

// The trend's real months as bars (a part month says so), and its estimate months as separate bars.
export function trendBars(panel: Extract<Panel, { kind: "trend" }>): { bars: Bar[]; estimates: Bar[] } {
  return {
    bars: panel.months.map((month) => ({
      label: monthLabel(month.month),
      value: month.revenue,
      detail: `${plural(month.orders, "order")}${month.partial ? ", part of the month" : ""}`,
    })),
    estimates: panel.forecast.map((point) => ({ label: monthLabel(point.month), value: point.revenue, detail: "estimate from the trend" })),
  };
}

export function rankingBars(panel: Extract<Panel, { kind: "ranking" }>): Bar[] {
  return panel.rows.map((row) => ({ label: row.label, value: row.value, detail: row.detail }));
}
