// The SalesChart's plain logic, kept apart from React so vitest can test it.

// get_sales_summary's structuredContent (its outputSchema in src/server.ts). Each
// group is one row of the reviewed summary SQL in src/sales.ts:
//   month:    { month: "2026-01", orders, revenue }
//   product:  { product, category, units, revenue }
//   customer: { customer, city, orders, revenue }
export interface SalesSummary {
  group_by: string;
  title: string;
  from: string | null;
  to: string | null;
  total: { orders: number; revenue: number };
  groups: Record<string, string | number | boolean | null>[];
}

export interface Bar {
  label: string;
  // What the bar measures: revenue in PKR.
  value: number;
  // A second line for the tooltip and the table, e.g. "12 orders" or "40 units, Flour".
  detail: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2026-03" -> "Mar 2026". Anything else is shown as it came.
export function monthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  const index = Number(match[2]) - 1;
  return index >= 0 && index < 12 ? `${MONTHS[index]} ${match[1]}` : month;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// Turns the summary into bars. Months stay in time order (the SQL sorts them);
// products and customers stay in the SQL's order, highest revenue first.
export function toBars(summary: SalesSummary): Bar[] {
  return summary.groups.map((row) => {
    const value = Number(row.revenue ?? 0);
    if (summary.group_by === "month") {
      return { label: monthLabel(String(row.month)), value, detail: plural(Number(row.orders ?? 0), "order") };
    }
    if (summary.group_by === "product") {
      const category = row.category ? `, ${row.category}` : "";
      return { label: String(row.product), value, detail: `${plural(Number(row.units ?? 0), "unit")}${category}` };
    }
    const city = row.city ? `, ${row.city}` : "";
    return { label: String(row.customer), value, detail: `${plural(Number(row.orders ?? 0), "order")}${city}` };
  });
}

// A round top for the axis, so its labels read well: 1, 2, 2.5 or 5 times a power
// of ten, at or above the largest bar. Zero bars still get a usable axis.
export function niceMax(largest: number): number {
  if (!(largest > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(largest));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * power >= largest) return step * power;
  }
  return 10 * power;
}

// Short money for axis ticks: 950, 12.5K, 3.2M.
export function shortPkr(amount: number): string {
  const abs = Math.abs(amount);
  if (abs >= 1_000_000) return `${trim(amount / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(amount / 1_000)}K`;
  return String(Math.round(amount));
}

const trim = (value: number) => value.toFixed(1).replace(/\.0$/, "");
