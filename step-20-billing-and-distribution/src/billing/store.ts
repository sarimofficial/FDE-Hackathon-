// Step 20: the billing tables in Neon (db/migrations/0017_billing.sql): SQL text and typed rows.
// Every function here takes a client from forTenant(), so row-level security applies: the company is already set.
import type { Client } from "pg";
import { forTenant } from "../tenant";
import { salesDatabaseFor } from "../tenancy/router";
import type { TenantContext } from "../tenancy/context";
import { type CompanyPlan, effectivePlan, FREE, PLAN_IDS, type PaidPlanId, type PlanId, type PlanStatus } from "./plans";

export const PLAN_SQL = "SELECT plan, status FROM company_plan WHERE org_id = $1";
export const RECORD_CHECKOUT_SQL =
  "INSERT INTO checkout_sessions (session_id, org_id, plan, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT (session_id) DO NOTHING";
export const CHECKOUT_PLAN_SQL = "SELECT plan FROM checkout_sessions WHERE org_id = $1 AND session_id = $2";
export const COMPLETE_CHECKOUT_SQL = "UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2 AND completed_at IS NULL";
// One Stripe event at a time per company: two events for the same company (a payment and a cancellation, say)
// take turns, so each one compares its time with the plan change the other one made.
export const BILLING_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('billing:' || $1, 0))";
export const LAST_EVENT_SQL = "SELECT event_created FROM company_plan WHERE org_id = $1";
// The event ID is the primary key: a second delivery of the same event inserts nothing, so it changes nothing.
export const RECORD_EVENT_SQL =
  "INSERT INTO billing_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id";
export const SET_PLAN_SQL = `
  INSERT INTO company_plan (org_id, plan, status, stripe_customer_id, stripe_subscription_id, event_created, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, now())
  ON CONFLICT (org_id) DO UPDATE SET
    plan = excluded.plan,
    status = excluded.status,
    stripe_customer_id = COALESCE(excluded.stripe_customer_id, company_plan.stripe_customer_id),
    stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, company_plan.stripe_subscription_id),
    event_created = excluded.event_created,
    updated_at = now()`;

const isPlan = (value: unknown): value is PlanId => typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
const isStatus = (value: unknown): value is PlanStatus => value === "active" || value === "past_due" || value === "canceled";

// The company's plan. No row (never paid) means the free plan.
export async function planOf(pg: Client, orgId: string): Promise<CompanyPlan> {
  const row = (await pg.query<{ plan: string; status: string }>(PLAN_SQL, [orgId])).rows[0];
  if (!row || !isPlan(row.plan) || !isStatus(row.status)) return FREE;
  return { plan: row.plan, status: row.status };
}

// Billing always lives in the shared database (see the migration), whatever the company's tier.
export function billingDatabase(bindings: object): string | null {
  const route = salesDatabaseFor(bindings, { tier: "shared", databaseBinding: null });
  return route.ok ? route.connectionString : null;
}

// The company's plan, read in its own read-only transaction: for tool calls and for background work.
export async function readPlan(connectionString: string, caller: Pick<TenantContext, "orgId">): Promise<CompanyPlan> {
  return forTenant(connectionString, caller, (pg) => planOf(pg, caller.orgId), { readOnly: true });
}

// Background work (a queued import batch, a report run) checks this right before it does anything, so a plan
// cancelled after the work was queued stops it at its next check. Null: still allowed; otherwise why not.
export const PLAN_ENDED_REASON =
  "The company's plan no longer includes background imports and reports (the subscription ended or a payment is overdue), so the rest of this work was stopped.";
export async function backgroundRefusal(bindings: object, orgId: string): Promise<string | null> {
  const database = billingDatabase(bindings);
  // Fail closed: if the plan cannot be found, the work does not go on on a plan nobody checked.
  if (!database) return "The company's plan could not be checked, so the rest of this work was stopped.";
  const company = await readPlan(database, { orgId });
  return effectivePlan(company).background ? null : PLAN_ENDED_REASON;
}

export async function recordCheckout(pg: Client, orgId: string, sessionId: string, plan: PaidPlanId, userId: string): Promise<void> {
  await pg.query(RECORD_CHECKOUT_SQL, [sessionId, orgId, plan, userId]);
}

// The plan this company's own record says a checkout session was for (never the session's metadata).
export async function checkoutPlan(pg: Client, orgId: string, sessionId: string): Promise<PaidPlanId | null> {
  const plan = (await pg.query<{ plan: string }>(CHECKOUT_PLAN_SQL, [orgId, sessionId])).rows[0]?.plan;
  return plan === "pro" || plan === "team" ? plan : null;
}

export interface PlanChange {
  plan: PlanId;
  status: PlanStatus;
  customerId: string | null;
  subscriptionId: string | null;
}
export interface BillingEventInfo {
  id: string;
  type: string;
  created: number; // Unix seconds, Stripe's own time for the event
}
export type EventOutcome = "applied" | "older" | "duplicate" | "ignored";

// Applies one verified Stripe event to the company: at most once per event ID, and never if a newer event has
// already set the plan. `change` is null for an event that changes nothing here (it is still recorded).
export async function applyBillingEvent(pg: Client, orgId: string, event: BillingEventInfo, change: PlanChange | null): Promise<EventOutcome> {
  await pg.query(BILLING_LOCK_SQL, [orgId]);
  const last = Number((await pg.query<{ event_created: string }>(LAST_EVENT_SQL, [orgId])).rows[0]?.event_created ?? 0);
  const outcome: Exclude<EventOutcome, "duplicate"> = change === null ? "ignored" : event.created < last ? "older" : "applied";
  const inserted = await pg.query(RECORD_EVENT_SQL, [event.id, orgId, event.type, event.created, outcome]);
  if (inserted.rowCount === 0) return "duplicate";
  if (outcome === "applied" && change) {
    await pg.query(SET_PLAN_SQL, [orgId, change.plan, change.status, change.customerId, change.subscriptionId, event.created]);
  }
  return outcome;
}

export async function completeCheckout(pg: Client, orgId: string, sessionId: string): Promise<void> {
  await pg.query(COMPLETE_CHECKOUT_SQL, [orgId, sessionId]);
}
