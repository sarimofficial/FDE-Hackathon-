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

// Step 19: Bar, monthLabel, niceMax and shortPkr now live in the widget library (widgets/shared/chart.ts).
import { monthLabel, type Bar } from "../shared/chart";
export { monthLabel, niceMax, shortPkr, type Bar } from "../shared/chart";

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
