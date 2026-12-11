// Publishing events from the outbox to the events queue (step 15).
//
// The order and its events are already committed when this runs, so nothing here can lose an event:
//   - publishRecorded: right after create_order commits, the new events' IDs go to the queue, then their rows
//     are marked published. If the queue cannot be reached, the tool still answers (the order IS saved) and
//     the rows stay unpublished.
//   - sweepUnpublished: a scheduled job (the cron trigger in wrangler.jsonc) finds rows that have stayed
//     unpublished for a while and sends them again. It runs with no person behind it, under the service
//     identity "outbox-sweep": it only moves IDs the server itself wrote to the queue, and every message
//     carries the envelope stored with its event, so the consumer re-checks everything as usual.
// If a send succeeded but marking the row failed, the sweep sends that event a second time. That is safe:
// the consumer delivers each event at most once per subscription (src/events/company-events.ts claim()).
import { z } from "zod";
import { inSpan } from "../observability";
import { recordAudit } from "../audit";
import { errorKind } from "../safe-log";
import { tierOf } from "../tenancy/context";
import { isTenantPart, type TenantEnvelope } from "../tenancy/names";
import { salesDatabaseFor } from "../tenancy/router";
import { forTenant } from "../tenant";
import { markPublished, type Recorded, UNPUBLISHED_SQL } from "./outbox";

// Step 18: each environment has its own events queue (…-dev-events, …-staging-events, …-events), told apart
// by the end of the name, like the order-imports queues (src/imports/message.ts).
export const EVENTS_SUFFIX = "-events";
export const EVENTS_QUEUE = `learn-mcp-step-20${EVENTS_SUFFIX}`; // production's name

export function isEventsQueue(name: string): boolean {
  return name.startsWith("learn-mcp-step-20") && name.endsWith(EVENTS_SUFFIX);
}
export const SWEEP_IDENTITY = "outbox-sweep";
// An event still unpublished this long after it was written is considered lost on the way to the queue.
export const SWEEP_AFTER_SECONDS = 120;
export const SWEEP_BATCH = 100;

const Envelope = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) });

// One message per event: only its ID and the tenant envelope. The consumer reads the event itself from the
// company's outbox, so a message cannot carry a payload that was never written there.
export const EventMessage = z.object({ envelope: Envelope, event_id: z.uuid() });
export type EventMessage = z.infer<typeof EventMessage>;

export async function sendToQueue(queue: Queue<EventMessage>, envelope: TenantEnvelope, eventIds: string[]): Promise<void> {
  if (eventIds.length === 0) return;
  // Step 17: a span around the queue send (src/observability.ts).
  await inSpan("queue.send", { "messaging.system": "cloudflare_queues", "messaging.destination.name": "EVENTS", "messaging.batch.message_count": eventIds.length }, () =>
    queue.sendBatch(eventIds.map((event_id) => ({ body: { envelope, event_id } }))),
  );
}

// After the commit: queue, then mark. Returns whether the events reached the queue; never throws.
export async function publishRecorded(
  queue: Queue<EventMessage>,
  write: <T>(work: (pg: import("pg").Client) => Promise<T>) => Promise<T>,
  envelope: TenantEnvelope,
  recorded: Recorded[],
): Promise<boolean> {
  if (recorded.length === 0) return true;
  const ids = recorded.map((event) => event.event_id);
  try {
    await sendToQueue(queue, envelope, ids);
  } catch (error) {
    console.error(`events: ${ids.length} event(s) stay in the outbox for the sweep; the queue send failed: ${(error as Error).name}`);
    return false;
  }
  try {
    await write((pg) => markPublished(pg, envelope.orgId, ids));
  } catch (error) {
    // Already on the queue; the sweep may send them again, and the consumer ignores the copy.
    console.error(`events: sent, but not marked published: ${(error as Error).name}`);
  }
  return true;
}

export interface SweepDeps {
  db: D1Database; // the companies and the tenant registry
  bindings: object; // the Hyperdrive bindings the tenant router picks from
  queue: Queue<EventMessage>;
  olderThanSeconds?: number;
}

export interface SweepReport {
  companies: number;
  republished: number;
  failed: string[]; // company IDs whose sweep failed this time (tried again next time)
}

// The audit row of one company's sweep: a service, not a person, and no client app.
function sweepAudit(outcome: "ok") {
  return { actorKind: "service" as const, actor: SWEEP_IDENTITY, clientId: null, tool: "events.sweep", outcome, requestId: `sweep-${crypto.randomUUID()}` };
}

// Every company, one at a time, each in its own transaction through the tenant router and forTenant.
export async function sweepUnpublished(deps: SweepDeps): Promise<SweepReport> {
  const report: SweepReport = { companies: 0, republished: 0, failed: [] };
  const companies = (await deps.db.prepare('SELECT "id" FROM "organization" ORDER BY "id"').all<{ id: string }>()).results;
  for (const { id: orgId } of companies) {
    if (!isTenantPart(orgId)) continue;
    report.companies += 1;
    try {
      const route = salesDatabaseFor(deps.bindings, await tierOf(deps.db, orgId));
      if (!route.ok) throw new Error("no sales database for this company");
      const stale = await forTenant(
        route.connectionString,
        { orgId },
        async (pg) => (await pg.query<{ event_id: string; envelope: TenantEnvelope }>(UNPUBLISHED_SQL, [orgId, deps.olderThanSeconds ?? SWEEP_AFTER_SECONDS, SWEEP_BATCH])).rows,
        { readOnly: true },
      );
      if (stale.length === 0) continue;
      await inSpan("queue.send", { "messaging.system": "cloudflare_queues", "messaging.destination.name": "EVENTS", "messaging.batch.message_count": stale.length }, () =>
        deps.queue.sendBatch(stale.map((row) => ({ body: { envelope: row.envelope, event_id: row.event_id } }))),
      );
      // Step 16: the same transaction that marks the events published writes the audit row, under the sweep's own
      // service identity (no person is behind a scheduled job), so the company's log shows who sent them.
      await forTenant(
        route.connectionString,
        { orgId },
        async (pg) => {
          await markPublished(pg, orgId, stale.map((row) => row.event_id));
          await recordAudit(pg, orgId, sweepAudit("ok"));
        },
        { readOnly: false },
      );
      report.republished += stale.length;
    } catch (error) {
      console.error(`events sweep (${SWEEP_IDENTITY}): company ${orgId} failed: ${errorKind(error)}`);
      report.failed.push(orgId);
    }
  }
  console.log(JSON.stringify({ event: "events_sweep", identity: SWEEP_IDENTITY, ...report, failed: report.failed.length }));
  return report;
}
