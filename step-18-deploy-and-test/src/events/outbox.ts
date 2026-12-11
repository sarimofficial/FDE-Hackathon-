// The events outbox (step 15, db/migrations/0015_events.sql): writing an event in the same transaction as the
// change that caused it, and reading events back for events/poll, list_recent_events and the queue consumer.
//
// Like every query in this server, each statement is fixed SQL with $-parameters, $1 is always the caller's
// company, and it runs only inside forTenant (src/tenant.ts), so row-level security checks every row too.
import type { Client } from "pg";
import type { TenantEnvelope } from "../tenancy/names";
import { type EventName, ORDER_CREATED, OrderCreated, THRESHOLD_REACHED, ThresholdReached } from "./definitions";

// Two orders of one company take turns here, so each event gets the next number in its company's stream
// and the cursor never skips an event that commits late. Released at COMMIT or ROLLBACK.
export const LOCK_EVENTS_SQL = "SELECT pg_advisory_xact_lock(hashtext('events:' || $1))";

// The next number in the company's stream, and the row. A second event with the same dedup key (the same
// order, or the same month and target) is not written again: the insert does nothing and returns no row.
export const INSERT_EVENT_SQL = `
  INSERT INTO public.events (org_id, seq, name, dedup_key, data, envelope)
  SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4::jsonb, $5::jsonb FROM public.events WHERE org_id = $1
  ON CONFLICT (org_id, name, dedup_key) DO NOTHING
  RETURNING event_id::text AS event_id, seq`;

export const MONTHLY_TARGET_SQL = "SELECT monthly_sales_target::float8 AS target FROM public.company_playbook WHERE org_id = $1";

// The month's sales, the same sum as get_sales_summary (quantity x the price stored on each line).
export const MONTH_TOTAL_SQL = `
  SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS total
  FROM public.orders o
  JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND o.order_date >= date_trunc('month', $2::date)
    AND o.order_date < date_trunc('month', $2::date) + interval '1 month'`;

export const MARK_PUBLISHED_SQL = `
  UPDATE public.events SET published_at = now()
  WHERE org_id = $1 AND event_id = ANY ($2::uuid[]) AND published_at IS NULL`;

// Events committed a while ago that never reached the queue (the send after the commit failed).
export const UNPUBLISHED_SQL = `
  SELECT event_id::text AS event_id, envelope FROM public.events
  WHERE org_id = $1 AND published_at IS NULL AND created_at < now() - make_interval(secs => $2)
  ORDER BY seq LIMIT $3`;

export const FIND_EVENT_SQL = `
  SELECT seq, event_id::text AS event_id, name, data, envelope, created_at FROM public.events
  WHERE org_id = $1 AND event_id = $2::uuid`;

// events/poll: one event type after a position, oldest first, optionally only big orders.
export const POLL_SQL = `
  SELECT seq, event_id::text AS event_id, name, data, created_at FROM public.events
  WHERE org_id = $1 AND name = $2 AND seq > $3
    AND ($4::numeric IS NULL OR (data->>'total')::numeric >= $4::numeric)
  ORDER BY seq LIMIT $5`;

// Where the company's stream is now: a poll or subscription with no cursor starts here.
export const HEAD_SQL = "SELECT coalesce(max(seq), 0)::int AS head FROM public.events WHERE org_id = $1";

// list_recent_events: the newest first, of one type or both.
export const RECENT_SQL = `
  SELECT seq, event_id::text AS event_id, name, data, created_at, published_at IS NOT NULL AS published
  FROM public.events
  WHERE org_id = $1 AND ($2::text IS NULL OR name = $2)
  ORDER BY seq DESC LIMIT $3`;

export interface Recorded {
  event_id: string;
  seq: number;
  name: EventName;
  data: Record<string, unknown>;
}

export interface EventRow {
  seq: number;
  event_id: string;
  name: EventName;
  data: Record<string, unknown>;
  created_at: Date;
}

async function insertEvent(pg: Client, envelope: TenantEnvelope, name: EventName, dedupKey: string, data: Record<string, unknown>): Promise<Recorded | null> {
  const row = (await pg.query<{ event_id: string; seq: number }>(INSERT_EVENT_SQL, [envelope.orgId, name, dedupKey, JSON.stringify(data), JSON.stringify(envelope)]))
    .rows[0];
  return row ? { event_id: row.event_id, seq: row.seq, name, data } : null;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

// Called INSIDE create_order's transaction, after the order and its lines are written. Writes order.created
// and, if this order took the month to the company's monthly sales target, sales.threshold_reached. If
// anything here fails, the whole transaction (the order too) rolls back: an order never exists without its event.
export async function recordOrderEvents(
  pg: Client,
  envelope: TenantEnvelope,
  order: { order_no: string; order_date: string; customer: string; lines: unknown[]; total: number },
  currency: string,
): Promise<Recorded[]> {
  const orgId = envelope.orgId;
  await pg.query(LOCK_EVENTS_SQL, [orgId]);
  const recorded: Recorded[] = [];

  const created = OrderCreated.parse({
    order_no: order.order_no,
    order_date: order.order_date,
    customer_name: order.customer,
    lines: order.lines.length,
    total: order.total,
    currency,
  });
  const first = await insertEvent(pg, envelope, ORDER_CREATED, `order:${order.order_no}`, created);
  if (first) recorded.push(first);

  const target = (await pg.query<{ target: number | null }>(MONTHLY_TARGET_SQL, [orgId])).rows[0]?.target ?? null;
  if (target !== null) {
    const total = round2((await pg.query<{ total: number }>(MONTH_TOTAL_SQL, [orgId, order.order_date])).rows[0]!.total);
    if (total >= target) {
      const month = order.order_date.slice(0, 7);
      const reached = ThresholdReached.parse({ month, total, threshold: target, currency, order_no: order.order_no });
      // Once per month and target: the unique key turns a second crossing into "nothing written".
      const second = await insertEvent(pg, envelope, THRESHOLD_REACHED, `month:${month}:target:${target}`, reached);
      if (second) recorded.push(second);
    }
  }
  return recorded;
}

export async function markPublished(pg: Client, orgId: string, eventIds: string[]): Promise<void> {
  if (eventIds.length > 0) await pg.query(MARK_PUBLISHED_SQL, [orgId, eventIds]);
}

export async function findEvent(pg: Client, orgId: string, eventId: string): Promise<(EventRow & { envelope: TenantEnvelope }) | null> {
  return (await pg.query<EventRow & { envelope: TenantEnvelope }>(FIND_EVENT_SQL, [orgId, eventId])).rows[0] ?? null;
}

export async function headOf(pg: Client, orgId: string): Promise<number> {
  return (await pg.query<{ head: number }>(HEAD_SQL, [orgId])).rows[0]!.head;
}

export async function eventsAfter(pg: Client, orgId: string, name: EventName, after: number, minTotal: number | null, limit: number): Promise<EventRow[]> {
  return (await pg.query<EventRow>(POLL_SQL, [orgId, name, after, minTotal, limit])).rows;
}

export async function recentEvents(pg: Client, orgId: string, name: EventName | null, limit: number): Promise<(EventRow & { published: boolean })[]> {
  return (await pg.query<EventRow & { published: boolean }>(RECENT_SQL, [orgId, name, limit])).rows;
}

// ---------- cursors ----------

// A cursor is a position in one company's stream. Like list_orders' cursor (src/orders.ts), it carries a short
// hash of the company, so a cursor made for one company is refused for any other. Opaque to the client.
async function companyTag(orgId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`events cursor:${orgId}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function encodeEventCursor(orgId: string, seq: number): Promise<string> {
  return btoa(JSON.stringify({ s: seq, c: await companyTag(orgId) })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// The position, or null for anything that is not a cursor this server made for this company.
export async function decodeEventCursor(orgId: string, text: string): Promise<number | null> {
  try {
    const parsed = JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/"))) as { s?: unknown; c?: unknown };
    if (typeof parsed.s !== "number" || !Number.isInteger(parsed.s) || parsed.s < 0) return null;
    return parsed.c === (await companyTag(orgId)) ? parsed.s : null;
  } catch {
    return null;
  }
}
