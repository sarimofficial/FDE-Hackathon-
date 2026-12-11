// Step 19: the intent-driven sales dashboard (book lesson 20.10, "approved parts").
//
// The model does not write the screen. It picks up to MAX_PANELS panels from the fixed list below (PANEL_KINDS),
// in the order the user's question needs them, and this module fills each one with the caller's company's live
// data. The Dashboard widget (widgets/dashboard/) knows how to draw each kind and nothing else, so whatever the
// model asks for, the screen is built only from reviewed parts:
//
//   kpis             revenue, orders, average order and customers, against the period just before   Neon
//   trend            revenue month by month, with an optional estimate for the next 1 to 3 months   Neon
//   ranking          the top products, customers, categories or cities by revenue                   Neon
//   orders           the latest orders in the period                                                Neon
//   quiet_customers  customers who have gone longest without ordering                               Neon
//   draft            the person's own draft order                                     Durable Object (step 11)
//   imports          the person's latest bulk import                                  Queue (step 12), via Neon
//   reports          the person's latest sales report                                 Workflow (step 13), via Neon
//
// Every query is fixed SQL with the company as $1, run in the caller's forTenant transaction (row-level
// security), so a dashboard can only ever show the caller's own company. The model chooses kinds, dates and
// counts; it never supplies SQL, a company or a person.
import type { Client } from "pg";
import { z } from "zod";
import type { ImportReport } from "./imports/imports";
import { importReport } from "./imports/imports";
import { listOrders } from "./orders";
import { periodOf as reportPeriod } from "./reports/report";
import { findReport, viewOf } from "./reports/store";
import { answerQuestion, type QuestionName, type Row } from "./sales";
import type { Draft } from "./user-state";

export const PANEL_KINDS = ["kpis", "trend", "ranking", "orders", "quiet_customers", "draft", "imports", "reports"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];
export const RANKING_BY = ["product", "customer", "category", "city"] as const;
export type RankingBy = (typeof RANKING_BY)[number];

export const MAX_PANELS = 6;
export const DEFAULT_DAYS = 90; // the period when the model gives no dates: the last 90 days, today included
export const MAX_FORECAST_MONTHS = 3;
export const MIN_FIT_MONTHS = 3; // a straight line through fewer full months is not worth showing
export const DEFAULT_ROWS = 5;
export const MAX_RANKING_ROWS = 10;
export const MAX_LIST_ROWS = 20;

// One panel as the model asks for it. Flat on purpose (no oneOf): every client's tool-input form handles it, and the
// fields a kind does not use are ignored. .strict(): an extra field such as org_id is refused, not ignored.
export const PanelSpec = z
  .object({
    kind: z.enum(PANEL_KINDS).describe(
      "kpis: headline numbers with the change against the period before. trend: revenue by month, with forecast_months " +
        "for an estimate. ranking: top items by revenue (set by). orders: the latest orders. quiet_customers: customers " +
        "longest without an order. draft: the user's own draft order. imports: the user's latest bulk import. " +
        "reports: the user's latest sales report.",
    ),
    by: z.enum(RANKING_BY).optional().describe("For ranking only: product, customer, category or city. Default product."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIST_ROWS)
      .optional()
      .describe(`For ranking (up to ${MAX_RANKING_ROWS}), orders and quiet_customers (up to ${MAX_LIST_ROWS}): how many rows. Default ${DEFAULT_ROWS}.`),
    forecast_months: z
      .number()
      .int()
      .min(0)
      .max(MAX_FORECAST_MONTHS)
      .optional()
      .describe(`For trend only: how many months after the period to estimate, 0 to ${MAX_FORECAST_MONTHS}. Default 0.`),
  })
  .strict();
export type PanelSpec = z.infer<typeof PanelSpec>;

// ---------- the period ----------

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const isoOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
export const addDays = (iso: string, days: number) => isoOf(dayNumber(iso) + days);

export interface Period {
  from: string;
  to: string;
  days: number;
  // The same number of days just before, for the KPI comparison.
  previous_from: string;
  previous_to: string;
}

// Both dates inclusive. No dates: the last DEFAULT_DAYS days up to today. Only "to": the DEFAULT_DAYS days ending
// then. Only "from": from then to today. The caller checks that from is not after to.
export function periodFor(from: string | undefined, to: string | undefined, today: string): Period {
  const end = to ?? today;
  const start = from ?? addDays(end, -(DEFAULT_DAYS - 1));
  const days = dayNumber(end) - dayNumber(start) + 1;
  const previousTo = addDays(start, -1);
  return { from: start, to: end, days, previous_from: addDays(previousTo, -(days - 1)), previous_to: previousTo };
}

// ---------- the fixed queries (the data matrix in test/data-matrix.test.ts runs each one for two companies) ----------

// Headline numbers for one period: $1 company, $2 and $3 the dates (inclusive).
export const DASHBOARD_KPIS_SQL = `
  SELECT count(*)::int AS orders, coalesce(round(sum(total), 2), 0)::float8 AS revenue,
         coalesce(round(avg(total), 2), 0)::float8 AS average_order_value,
         count(DISTINCT customer_id)::int AS customers
  FROM (SELECT o.order_id, o.customer_id, sum(i.quantity * i.unit_price) AS total
        FROM public.orders o
        JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date
        GROUP BY o.order_id, o.customer_id) AS per_order`;

// Rankings reuse the reviewed report questions of answer_business_question (src/sales.ts).
const RANKING_QUESTIONS: Record<RankingBy, QuestionName> = {
  product: "top_products",
  customer: "best_customers",
  category: "revenue_by_category",
  city: "revenue_by_city",
};
const RANKING_NOUNS: Record<RankingBy, string> = { product: "products", customer: "customers", category: "categories", city: "cities" };

// ---------- what each panel holds (the widget's input; mirrored in widgets/dashboard/dashboard.ts) ----------

export interface Kpis {
  orders: number;
  revenue: number;
  average_order_value: number;
  customers: number;
}
export interface MonthPoint {
  month: string; // YYYY-MM
  orders: number;
  revenue: number;
  partial: boolean; // the period covers only part of this month
}
export interface ForecastPoint {
  month: string;
  revenue: number;
}
export interface RankRow {
  label: string;
  detail: string;
  value: number;
}

export type PanelData =
  | { kind: "kpis"; title: string; current: Kpis; previous: Kpis; previous_from: string; previous_to: string }
  | { kind: "trend"; title: string; months: MonthPoint[]; forecast: ForecastPoint[]; forecast_note: string | null }
  | { kind: "ranking"; title: string; by: RankingBy; rows: RankRow[] }
  | { kind: "orders"; title: string; orders: Row[] }
  | { kind: "quiet_customers"; title: string; customers: Row[] }
  | { kind: "draft"; title: string; draft: Omit<Draft, "updated_at"> | null }
  | { kind: "imports"; title: string; latest: Omit<ImportReport, "failures"> | null }
  | { kind: "reports"; title: string; latest: ReportSummary | null };

export interface ReportSummary {
  report_id: string;
  period: string;
  status: string;
  finished: boolean;
  started_at: string;
  stopped_reason: string | null;
  totals: { orders: number; revenue: number; average_order_value: number } | null;
}

// ---------- the forecast ----------

// The months a period touches, each marked partial when the period starts after its first day or ends before its last.
export function markPartial(rows: { month: string; orders: number; revenue: number }[], period: Pick<Period, "from" | "to">): MonthPoint[] {
  return rows.map((row) => {
    const first = `${row.month}-01`;
    const last = addDays(nextMonth(row.month) + "-01", -1);
    return { ...row, partial: period.from > first || period.to < last };
  });
}

export function nextMonth(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, "0")}`;
}

// A straight line (least squares) through the revenue of the FULL months, carried on for `ahead` months after the
// last full month. A part month would drag the line down, so it is left out of the fit; if the period ends in a part
// month, the first estimate is for that whole month. Plain and explainable on purpose: it is an estimate from the
// trend, not a prediction, and the widget and the text both say so. Fewer than MIN_FIT_MONTHS full months: no line.
export function forecast(months: MonthPoint[], ahead: number): { points: ForecastPoint[]; note: string | null } {
  if (ahead <= 0) return { points: [], note: null };
  const full = months.filter((month) => !month.partial);
  if (full.length < MIN_FIT_MONTHS) {
    return { points: [], note: `No estimate: it needs at least ${MIN_FIT_MONTHS} full months in the period, and there are ${full.length}.` };
  }
  const n = full.length;
  const meanX = (n - 1) / 2;
  const meanY = full.reduce((sum, month) => sum + month.revenue, 0) / n;
  let top = 0;
  let bottom = 0;
  full.forEach((month, x) => {
    top += (x - meanX) * (month.revenue - meanY);
    bottom += (x - meanX) ** 2;
  });
  const slope = bottom === 0 ? 0 : top / bottom;
  const points: ForecastPoint[] = [];
  let month = full[n - 1]!.month;
  for (let step = 1; step <= ahead; step++) {
    month = nextMonth(month);
    points.push({ month, revenue: Math.max(0, Math.round(meanY + slope * (n - 1 - meanX + step))) });
  }
  const direction = slope > 0 ? "rising" : slope < 0 ? "falling" : "flat";
  return {
    points,
    note: `Estimate: a straight line through ${n} full months (${direction}, about ${Math.round(Math.abs(slope)).toLocaleString("en-US")} a month). It follows the trend only; it knows nothing of seasons, prices or new customers.`,
  };
}

// ---------- filling the panels ----------

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function rankRows(by: RankingBy, rows: Row[]): RankRow[] {
  return rows.map((row) => {
    const value = Number(row.revenue ?? 0);
    switch (by) {
      case "product":
        return { label: String(row.product), value, detail: `${plural(Number(row.units ?? 0), "unit")}, ${String(row.category ?? "")}` };
      case "customer":
        return { label: String(row.customer), value, detail: `${plural(Number(row.orders ?? 0), "order")}, ${String(row.city ?? "")}` };
      case "category":
        return { label: String(row.category), value, detail: plural(Number(row.units ?? 0), "unit") };
      case "city":
        return { label: String(row.city), value, detail: `${plural(Number(row.customers ?? 0), "customer")}, ${plural(Number(row.orders ?? 0), "order")}` };
    }
  });
}

async function kpisFor(pg: Client, orgId: string, from: string, to: string): Promise<Kpis> {
  const row = (await pg.query<Kpis>(DASHBOARD_KPIS_SQL, [orgId, from, to])).rows[0];
  return row ?? { orders: 0, revenue: 0, average_order_value: 0, customers: 0 };
}

export interface DashboardInputs {
  orgId: string;
  userId: string;
  period: Period;
  panels: PanelSpec[];
  // The person's draft, read from their UserState object before the transaction (undefined: no draft panel asked).
  draft?: Draft | null;
}

// Fills every panel, in the order asked, inside ONE read-only forTenant transaction (the caller passes pg).
export async function buildPanels(pg: Client, inputs: DashboardInputs): Promise<PanelData[]> {
  const { orgId, userId, period } = inputs;
  const range = `${period.from} to ${period.to}`;
  const panels: PanelData[] = [];
  for (const spec of inputs.panels) {
    switch (spec.kind) {
      case "kpis": {
        const current = await kpisFor(pg, orgId, period.from, period.to);
        const previous = await kpisFor(pg, orgId, period.previous_from, period.previous_to);
        panels.push({ kind: "kpis", title: `Headline numbers, ${range}`, current, previous, previous_from: period.previous_from, previous_to: period.previous_to });
        break;
      }
      case "trend": {
        const rows = await answerQuestion(pg, orgId, "monthly_revenue", { from: period.from, to: period.to, limit: 1 });
        const months = markPartial(
          rows.map((row) => ({ month: String(row.month), orders: Number(row.orders ?? 0), revenue: Number(row.revenue ?? 0) })),
          period,
        );
        const estimate = forecast(months, spec.forecast_months ?? 0);
        const title = estimate.points.length > 0 ? `Revenue by month, with an estimate for ${plural(estimate.points.length, "month")} ahead` : "Revenue by month";
        panels.push({ kind: "trend", title: `${title}, ${range}`, months, forecast: estimate.points, forecast_note: estimate.note });
        break;
      }
      case "ranking": {
        const by = spec.by ?? "product";
        const limit = Math.min(spec.limit ?? DEFAULT_ROWS, MAX_RANKING_ROWS);
        const rows = (await answerQuestion(pg, orgId, RANKING_QUESTIONS[by], { from: period.from, to: period.to, limit })).slice(0, limit);
        panels.push({ kind: "ranking", title: `Top ${rows.length} ${RANKING_NOUNS[by]} by revenue, ${range}`, by, rows: rankRows(by, rows) });
        break;
      }
      case "orders": {
        const page = await listOrders(pg, orgId, { from: period.from, to: period.to }, null, spec.limit ?? DEFAULT_ROWS);
        panels.push({ kind: "orders", title: `Latest orders, ${range}`, orders: page.orders as Row[] });
        break;
      }
      case "quiet_customers": {
        // All time, not the period: "who has gone quiet" is about their last order whenever it was.
        const customers = await answerQuestion(pg, orgId, "customers_by_last_order", { limit: spec.limit ?? DEFAULT_ROWS });
        panels.push({ kind: "quiet_customers", title: "Customers longest without an order", customers });
        break;
      }
      case "draft": {
        const draft = inputs.draft ?? null;
        panels.push({ kind: "draft", title: "Your draft order", draft: draft ? { customer_email: draft.customer_email, order_date: draft.order_date, items: draft.items } : null });
        break;
      }
      case "imports": {
        const report = await importReport(pg, orgId, userId, null);
        const latest = report ? (({ failures: _failures, ...rest }) => rest)(report) : null;
        panels.push({ kind: "imports", title: "Your latest order import", latest });
        break;
      }
      case "reports": {
        const row = await findReport(pg, orgId, userId, null);
        const view = row ? viewOf(row) : null;
        panels.push({
          kind: "reports",
          title: "Your latest sales report",
          latest: view
            ? {
                report_id: view.report_id,
                period: reportPeriod(view),
                status: view.status,
                finished: view.finished,
                started_at: view.started_at,
                stopped_reason: view.stopped_reason,
                totals: view.report?.totals ?? null,
              }
            : null,
        });
        break;
      }
    }
  }
  return panels;
}

// ---------- the text every client gets (and the model reads) ----------

const money = (currency: string, amount: number) => `${currency} ${Math.round(amount).toLocaleString("en-US")}`;
const change = (now: number, before: number) =>
  before === 0 ? (now === 0 ? "no change" : "new") : `${now >= before ? "+" : ""}${(((now - before) / before) * 100).toFixed(1)}%`;

// One short block per panel. Names come from the company's data (written by people outside the chat), so they are
// JSON-quoted, and the tool adds the untrusted-data notice (src/untrusted.ts).
export function panelText(panel: PanelData, currency: string): string {
  const q = (value: unknown) => JSON.stringify(String(value ?? ""));
  switch (panel.kind) {
    case "kpis": {
      const { current: c, previous: p } = panel;
      return (
        `${panel.title} (against ${panel.previous_from} to ${panel.previous_to}): revenue ${money(currency, c.revenue)} (${change(c.revenue, p.revenue)}), ` +
        `${c.orders} orders (${change(c.orders, p.orders)}), average order ${money(currency, c.average_order_value)} (${change(c.average_order_value, p.average_order_value)}), ` +
        `${c.customers} customers (${change(c.customers, p.customers)}).`
      );
    }
    case "trend": {
      const months = panel.months.map((m) => `${m.month}${m.partial ? " (part month)" : ""}: ${money(currency, m.revenue)}`).join("; ");
      const ahead = panel.forecast.map((f) => `${f.month}: about ${money(currency, f.revenue)}`).join("; ");
      return `${panel.title}: ${months || "no sales"}.${ahead ? ` Estimate: ${ahead}.` : ""}${panel.forecast_note ? ` ${panel.forecast_note}` : ""}`;
    }
    case "ranking":
      return `${panel.title}: ${panel.rows.map((r, i) => `${i + 1}. ${q(r.label)} ${money(currency, r.value)} (${r.detail})`).join("; ") || "no sales"}.`;
    case "orders":
      return `${panel.title}: ${panel.orders.map((o) => `${o.order_no} ${o.order_date} ${q(o.customer)} ${money(currency, Number(o.total ?? 0))}`).join("; ") || "no orders"}.`;
    case "quiet_customers":
      return `${panel.title}: ${panel.customers.map((c) => `${q(c.customer)} last ordered ${c.last_order} (${c.days_since_last_order} days ago)`).join("; ") || "no customers with orders"}.`;
    case "draft":
      return panel.draft
        ? `${panel.title}: customer ${q(panel.draft.customer_email ?? "not chosen")}, ${panel.draft.items.map((l) => `${l.quantity} x ${q(l.product)}`).join("; ") || "no lines yet"}.`
        : `${panel.title}: there is no draft order.`;
    case "imports":
      return panel.latest
        ? `${panel.title}: ${panel.latest.status}, ${panel.latest.rows_created} of ${panel.latest.total_rows} rows imported, ${panel.latest.rows_failed} failed.`
        : `${panel.title}: no imports yet.`;
    case "reports":
      return panel.latest
        ? `${panel.title}: ${panel.latest.period}, ${panel.latest.status}${panel.latest.totals ? `, ${money(currency, panel.latest.totals.revenue)} from ${panel.latest.totals.orders} orders` : ""}.`
        : `${panel.title}: no reports yet.`;
  }
}
