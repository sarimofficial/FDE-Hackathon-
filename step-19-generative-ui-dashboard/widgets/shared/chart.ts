// Step 19: the chart logic every widget shares (moved here from widgets/sales-chart/chart.ts), kept apart from React
// so vitest can test it.

// One bar, whatever it measures: a month, a product, a customer, a city.
export interface Bar {
  label: string;
  // What the bar measures: an amount in the company's currency.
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

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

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

// The change from one period to the next, for a KPI card: "+12.5%", "-3.0%", "new" or "no change".
// direction says how to colour it (up is good for every KPI the dashboard shows).
export function changeOf(now: number, before: number): { text: string; direction: "up" | "down" | "flat" } {
  if (before === 0) return now === 0 ? { text: "no change", direction: "flat" } : { text: "new", direction: "up" };
  const percent = ((now - before) / before) * 100;
  if (Math.abs(percent) < 0.05) return { text: "no change", direction: "flat" };
  return { text: `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`, direction: percent > 0 ? "up" : "down" };
}
