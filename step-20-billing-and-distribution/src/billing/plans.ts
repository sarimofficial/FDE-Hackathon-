// Step 20: the three plans and what each tool call costs.
//
// What a company pays for is what costs Stockroom money to run (BILLING.md has the arithmetic):
// - every tool call: one Worker request, one or more Neon transactions through Hyperdrive, Durable Object calls;
// - background work (bulk imports on Queues, reports on Workflows): many more transactions per call, and
//   minutes of compute, so it is a paid feature;
// - a report: it reads every order of the year, so it costs many units, not one.
// The limits are counted in UNITS per calendar month (UTC): one unit per tool call, more for the heavy ones.
//
// The server decides on every call whether the company's plan allows it (src/server.ts). The model, the widget
// and the client never decide: they only see the answer.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLANS)[number];

export interface Plan {
  id: PlanId;
  title: string;
  monthlyUnits: number; // the monthly limit
  priceUsd: number; // per month, charged by Stripe (test mode)
  background: boolean; // bulk imports and sales reports (Queues and Workflows)
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", title: "Free", monthlyUnits: 200, priceUsd: 0, background: false },
  pro: { id: "pro", title: "Pro", monthlyUnits: 3_000, priceUsd: 19, background: true },
  team: { id: "team", title: "Team", monthlyUnits: 15_000, priceUsd: 49, background: true },
};

// A demo setting (the FREE_MONTHLY_UNITS variable): a lower Free limit, so a reviewer or a screenshot can reach the
// limit in a few calls instead of 200. It can only lower the limit, never raise it, and an unset or bad value keeps
// 200. src/index.ts applies it once when the Worker loads, before any request or usage object runs.
export function applyFreeMonthlyUnits(value: unknown): void {
  const units = Number(value);
  if (Number.isInteger(units) && units >= 1 && units < 200) PLANS.free.monthlyUnits = units;
}

export type PlanStatus = "active" | "past_due" | "canceled";

// A company's plan as stored in Neon (src/billing/store.ts). No row means the free plan.
export interface CompanyPlan {
  plan: PlanId;
  status: PlanStatus;
}
export const FREE: CompanyPlan = { plan: "free", status: "active" };

// The plan whose limits apply. A subscription that is past due or cancelled gets the free plan's limits, so the
// paid features stop at once, whatever the plan column still says.
export function effectivePlan(company: CompanyPlan): Plan {
  return company.status === "active" ? PLANS[company.plan] : PLANS.free;
}

// Tools that never cost a unit: a company that has reached its limit must still be able to see its plan and upgrade.
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

// The extra units of the heavy tools, on top of the one unit every call costs.
export const REPORT_UNITS_PER_YEAR = 250; // a year-end report reads a whole year of orders
export const IMPORT_ROWS_PER_UNIT = 10; // a bulk import costs one unit per 10 rows (rounded up)

export function reportUnits(years: number): number {
  return REPORT_UNITS_PER_YEAR * years;
}
export function importUnits(rows: number): number {
  return Math.max(1, Math.ceil(rows / IMPORT_ROWS_PER_UNIT));
}

// An action that would use this share of the monthly limit or more is confirmed by the person first (a form-mode
// elicitation that states the cost), as Supabase's server does before it creates a paid project.
export const CONFIRM_SHARE = 0.05;
export function needsCostConfirmation(units: number, plan: Plan): boolean {
  return units >= plan.monthlyUnits * CONFIRM_SHARE;
}

// The usage period: the calendar month in UTC, as "YYYY-MM". The counter starts again at 0 each month.
export function periodOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}
// When the current period ends (the first instant of next month, UTC), for "resets on ...".
export function periodEnd(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export const percent = (used: number, limit: number) => (limit <= 0 ? 100 : Math.min(100, Math.round((used / limit) * 100)));
