// The pure part of the TaskStatus widget: what the report's status means on screen.
// Tested in plain vitest (test/widgets.test.ts); the React part only draws it.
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

export interface ReportView {
  report_id: string;
  year: number;
  years?: number;
  status: ReportStatus;
  finished?: boolean;
  stage?: string;
  pages_read?: number;
  orders_read?: number;
  orders_total?: number | null;
  stopped_reason?: string | null;
  report?: {
    totals: { orders: number; revenue: number; average_order_value: number };
    by_month: { month: string; orders: number; revenue: number }[];
    top_products: { product: string; units: number; revenue: number }[];
    top_customers: { customer: string; orders: number; revenue: number }[];
  } | null;
}

// Statuses after which nothing changes by itself, so the widget stops asking.
// awaiting_approval is the report waiting for an admin: it is shown, not polled.
const STOPPED: ReportStatus[] = ["awaiting_approval", "published", "refused", "expired", "cancelled", "failed"];
export const isSettled = (status: ReportStatus) => STOPPED.includes(status);

// Waiting for the person who started the report to answer in the chat: polling is pointless too.
export const needsAnswer = (status: ReportStatus) => status === "awaiting_confirmation";

// How far along, 0 to 100, or null when it cannot be told (the size is not counted yet).
export function percentDone(view: ReportView): number | null {
  if (view.status === "awaiting_approval" || view.status === "published") return 100;
  if (!view.orders_total) return view.status === "queued" ? 0 : null;
  return Math.min(100, Math.round(((view.orders_read ?? 0) / view.orders_total) * 100));
}

export function headline(view: ReportView): string {
  const period = view.years && view.years > 1 ? `${view.year - view.years + 1} to ${view.year}` : String(view.year);
  switch (view.status) {
    case "queued":
      return `Report for ${period}: waiting to start`;
    case "running":
      return `Report for ${period}: reading orders`;
    case "awaiting_confirmation":
      return `Report for ${period}: waiting for your confirmation`;
    case "awaiting_approval":
      return `Report for ${period}: ready as a draft, waiting for an admin to approve it`;
    case "published":
      return `Report for ${period}: published`;
    case "refused":
    case "expired":
      return `Report for ${period}: not published`;
    case "cancelled":
      return `Report for ${period}: cancelled`;
    case "failed":
      return `Report for ${period}: could not be completed`;
  }
}
