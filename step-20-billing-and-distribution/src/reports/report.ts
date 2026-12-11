// The sales report (steps 13 and 14): what the Workflow is given, what it computes, and the SQL it reads
// the year's orders with. Nothing here talks to a database or to the Workflow engine, so all of it
// can be tested on its own (test/reports.test.ts).
//
// The run reads a year of orders in PAGES. Each page is one Workflow step, whose result (a small
// list of tallies) is saved by the engine. After a crash or a redeploy the run does not read the
// finished pages again: it replays their saved results and carries on with the next page.
import { z } from "zod";
import { isTenantPart } from "../tenancy/names";
import { quoted } from "../untrusted";

// These must match "workflows" in wrangler.jsonc (test/reports.test.ts reads that file). Step 18: this is
// production's name; staging's is learn-mcp-step-20-staging-sales-report. The code only uses the binding.
export const REPORT_WORKFLOW_NAME = "learn-mcp-step-20-sales-report";
export const REPORT_WORKFLOW_BINDING = "SALES_REPORT";

// The event type the run waits for, and how long it waits. An instance that is waiting uses no CPU
// and costs nothing while it waits; it counts only toward the account's concurrent instances.
export const APPROVAL_EVENT = "report-approval";
export const APPROVAL_TIMEOUT = "3 days";

// Step 14: a report that covers MORE than one year is a large one. After counting the orders, the run
// waits for the person who started it to confirm (the task's input_required), for at most a day.
export const CONFIRMATION_EVENT = "report-confirmation";
export const CONFIRMATION_TIMEOUT = "1 day";
export const MAX_YEARS = 3;

// Orders per page, and the most pages one report may use. A Workflow may have at most 1,024 steps on
// the free plan, so the cap keeps every report far below that: 80 pages is 20,000 orders.
export const PAGE_ORDERS = 250;
export const MAX_PAGES = 80;
export const TOP_N = 10;
// How many of a company's reports may be going at once (queued, running or waiting for approval).
export const MAX_ACTIVE_REPORTS = 5;

const Part = z.string().refine(isTenantPart, { error: "Not a safe company or user ID." });
const Envelope = z.object({ orgId: Part, userId: Part, requestId: z.string().min(1).max(128) });

// The Workflow's params: the step 7 tenant envelope plus what to report on. The run reads the company
// and the person ONLY from the envelope, and checks the params again when it starts (they are stored
// by the engine and outlive the request that made them).
export const ReportParams = z.object({
  kind: z.literal("sales-report"),
  envelope: Envelope,
  report_id: z.uuid(),
  year: z.number().int().min(2000).max(2100), // the LAST year the report covers
  years: z.number().int().min(1).max(MAX_YEARS).default(1), // how many calendar years, ending with `year`
});
// The INPUT type: `years` may be left out (a run started before step 14 has none, and means one year).
export type ReportParams = z.input<typeof ReportParams>;

// What approve_report sends to the waiting run. The approver is named by the verified tenant
// envelope of the request that sent it, never by a tool argument.
export const ApprovalEvent = z.object({ approver: Envelope });
export type ApprovalEvent = z.infer<typeof ApprovalEvent>;

// What the person's answer to a large report's question sends to the waiting run. The answerer is named
// by the verified tenant envelope of the request that sent it (tasks/update), never by anything in it.
export const ConfirmationEvent = z.object({ responder: Envelope, accepted: z.boolean() });
export type ConfirmationEvent = z.infer<typeof ConfirmationEvent>;

export const REPORT_STATUS = z.enum([
  "queued",
  "running",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "cancelled",
  "failed",
]);
export type ReportStatus =
  | "queued"
  | "running"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "cancelled"
  | "failed";
// The run has ended in one of these; nothing more will happen to the report.
export const REPORT_TERMINAL: readonly ReportStatus[] = ["published", "refused", "expired", "cancelled", "failed"];

// The first and last calendar year a report covers.
export const firstYearOf = (lastYear: number, years: number) => lastYear - years + 1;

// ---------- reading the year's orders, one page at a time ----------

// The report's years as a half-open range of dates, so December 31 of the last year is in and January 1
// after it is out. $2 is the FIRST year and $3 the LAST (the same two parameters in every query).
const IN_YEARS = "o.order_date >= make_date($2::int, 1, 1) AND o.order_date < make_date($3::int + 1, 1, 1)";

// Step "begin": the newest order of the year right now, and how many orders there are. Every page
// reads only orders up to this one, so an order that arrives while the run is going cannot make
// one page overlap another or the report disagree with itself.
export const SNAPSHOT_SQL = `
  SELECT coalesce(max(o.order_id), 0)::int AS max_order_id, count(*)::int AS orders
  FROM public.orders o WHERE o.org_id = $1 AND ${IN_YEARS}`;

// One page: the next PAGE_ORDERS orders after the previous page's last one (keyset paging by
// order_id, like list_orders: it stays correct however the data changes between pages).
export const PAGE_SQL = `
  SELECT o.order_id FROM public.orders o
  WHERE o.org_id = $1 AND ${IN_YEARS} AND o.order_id > $4::int AND o.order_id <= $5::int
  ORDER BY o.order_id LIMIT $6::int`;

// The page's totals by month, by product and by customer, computed by the database in ONE statement
// (so one consistent view of the page, and a few dozen rows come back instead of every order line).
// Amounts are quantity x the unit price copied onto the line when it was sold (step 5's design).
// A customer or product is grouped by its ID, so two customers with one name stay two.
export const PAGE_TALLIES_SQL = `
  WITH lines AS (
    SELECT o.order_id, to_char(o.order_date, 'YYYY-MM') AS month,
           cu.customer_id, cu.name AS customer, p.product_id, p.name AS product,
           i.quantity, round(i.quantity * i.unit_price, 2) AS amount
    FROM public.orders o
    JOIN public.customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    JOIN public.products p    ON p.org_id = o.org_id AND p.product_id = i.product_id
    WHERE o.org_id = $1 AND o.order_id = ANY ($2::int[])
  )
  SELECT 'month' AS kind, month AS key, month AS name, count(DISTINCT order_id)::int AS orders,
         sum(quantity)::int AS units, sum(amount)::float8 AS revenue
  FROM lines GROUP BY month
  UNION ALL
  SELECT 'product', product_id::text, product, count(DISTINCT order_id)::int, sum(quantity)::int, sum(amount)::float8
  FROM lines GROUP BY product_id, product
  UNION ALL
  SELECT 'customer', customer_id::text, customer, count(DISTINCT order_id)::int, sum(quantity)::int, sum(amount)::float8
  FROM lines GROUP BY customer_id, customer`;

export interface Tally {
  kind: "month" | "product" | "customer";
  key: string; // the month ("2026-03"), or the product's or customer's ID
  name: string;
  orders: number; // distinct orders that have a line for it
  units: number;
  revenue: number;
}

// What one page step returns (and the engine saves).
export interface PageResult {
  last_order_id: number; // where the next page starts
  orders: number; // orders on this page
  tallies: Tally[];
}

// Adds a page's tallies into the run's running totals. A page holds whole orders, so an order is
// counted on exactly one page, and adding the pages' tallies gives the year's tallies.
export function mergeTallies(into: Map<string, Tally>, tallies: readonly Tally[]): void {
  for (const tally of tallies) {
    const key = `${tally.kind}:${tally.key}`;
    const have = into.get(key);
    if (have) {
      have.orders += tally.orders;
      have.units += tally.units;
      have.revenue += tally.revenue;
    } else {
      into.set(key, { ...tally });
    }
  }
}

// ---------- the finished report ----------

const cents = (amount: number) => Math.round(amount * 100) / 100;

export const Report = z.object({
  year: z.number(), // the last year the report covers
  years: z.number().default(1), // how many years it covers (1 for a report made before step 14)
  generated_on: z.string(),
  totals: z.object({ orders: z.number(), revenue: z.number(), average_order_value: z.number() }),
  by_month: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(z.object({ product: z.string(), units: z.number(), revenue: z.number() })),
  top_customers: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.number() })),
});
export type Report = z.infer<typeof Report>;

// "2026", or "2025 to 2026" for a report over more than one year.
export const periodOf = (report: { year: number; years: number }) =>
  report.years > 1 ? `${firstYearOf(report.year, report.years)} to ${report.year}` : String(report.year);

// One short paragraph for the model to read out: the totals, the best month and the top three of each.
// Amounts have no currency here: they are in the company's currency, which the tool's text says.
export function summarizeReport(report: Report): string {
  const period = periodOf(report);
  if (report.totals.orders === 0) return `${period}: there were no orders.`;
  const best = [...report.by_month].sort((a, b) => b.revenue - a.revenue || a.month.localeCompare(b.month))[0]!;
  const top = (items: { name: string; revenue: number }[]) => items.slice(0, 3).map((item) => `${quoted(item.name)} (${item.revenue})`).join(", ") || "none"; // names are company data (src/untrusted.ts)
  return (
    `${period}: ${report.totals.orders} orders, revenue ${report.totals.revenue}, average order ${report.totals.average_order_value}. ` +
    `Best month: ${best.month} (${best.revenue}). ` +
    `Top products: ${top(report.top_products.map((p) => ({ name: p.product, revenue: p.revenue })))}. ` +
    `Top customers: ${top(report.top_customers.map((c) => ({ name: c.customer, revenue: c.revenue })))}.`
  );
}

// The same order the reports in src/sales.ts use: the most revenue first, then by name, so two runs
// over the same data give the same report.
const byRevenue = (a: Tally, b: Tally) => b.revenue - a.revenue || a.name.localeCompare(b.name) || a.key.localeCompare(b.key);

// Pure: the same tallies always give the same report, so the step that builds it is safe to retry.
// All twelve months of every year are listed, with zeros for a month with no sales, so the model never has to
// guess whether a missing month means "no sales" or "not read".
export function buildReport(year: number, years: number, generatedOn: string, tallies: readonly Tally[]): Report {
  const of = (kind: Tally["kind"]) => tallies.filter((tally) => tally.kind === kind);
  const months = new Map(of("month").map((tally) => [tally.key, tally]));
  const first = firstYearOf(year, years);
  const by_month = Array.from({ length: 12 * years }, (_, index) => {
    const month = `${first + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
    const found = months.get(month);
    return { month, orders: found?.orders ?? 0, revenue: cents(found?.revenue ?? 0) };
  });
  const orders = by_month.reduce((sum, month) => sum + month.orders, 0);
  const revenue = cents(by_month.reduce((sum, month) => sum + month.revenue, 0));
  return {
    year,
    years,
    generated_on: generatedOn,
    totals: { orders, revenue, average_order_value: orders > 0 ? cents(revenue / orders) : 0 },
    by_month,
    top_products: of("product")
      .sort(byRevenue)
      .slice(0, TOP_N)
      .map((tally) => ({ product: tally.name, units: tally.units, revenue: cents(tally.revenue) })),
    top_customers: of("customer")
      .sort(byRevenue)
      .slice(0, TOP_N)
      .map((tally) => ({ customer: tally.name, orders: tally.orders, revenue: cents(tally.revenue) })),
  };
}
