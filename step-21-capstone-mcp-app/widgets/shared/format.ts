// The logic every widget shares, kept apart from React so vitest can test it: amounts, quantities, dates, sorting
// and the scale of a chart's axis.

// How a badge or a headline number is coloured: by meaning, never by a fixed colour, so the host's theme decides.
export type Tone = "ok" | "warn" | "bad" | "info" | "muted";

// An amount in the company's own currency (the tool says which), whole, with thousands separators: PKR 12,500.
// Never converted: the currency setting only relabels amounts (get_company_settings).
export function money(amount: number, currency = "PKR"): string {
  return `${currency} ${Math.round(amount).toLocaleString("en-US")}`;
}

// A quantity with its unit: "12 pcs", "1,250 kg".
export function quantity(count: number, unit: string): string {
  return `${count.toLocaleString("en-US")} ${unit}`;
}

export const plural = (count: number, word: string) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2026-12-05" -> "5 Dec". Anything else is shown as it came.
export function dayLabel(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month}` : day;
}

// One bar of a bar list: a name, its value and a second line for the tooltip.
export interface Bar {
  label: string;
  value: number;
  detail: string;
}

// One day of a two-series chart: for example units sold (first) and units received (second).
export interface DayPair {
  label: string;
  first: number;
  second: number;
}

// A round top for the axis, so its labels read well: 1, 2, 2.5 or 5 times a power of ten, at or above the largest
// bar. Zero bars still get a usable axis.
export function niceMax(largest: number): number {
  if (!(largest > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(largest));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * power >= largest) return step * power;
  }
  return 10 * power;
}

// Short numbers for axis ticks: 950, 12.5K, 3.2M.
export function shortNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(value / 1_000)}K`;
  return String(Math.round(value));
}
const trim = (value: number) => value.toFixed(1).replace(/\.0$/, "");

// A sorted copy (the input is left alone): numbers by value, text without regard to case and with digits in
// numeric order, so "RICE-10KG" comes after "RICE-5KG".
export function sortRows<T>(rows: readonly T[], key: (row: T) => string | number, descending: boolean): T[] {
  return [...rows].sort((a, b) => {
    const x = key(a);
    const y = key(b);
    const order =
      typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true, sensitivity: "base" });
    return descending ? -order : order;
  });
}
