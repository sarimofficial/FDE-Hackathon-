// The events queue's consumer (step 15): delivers each event to the webhook subscribers of ITS company.
//
// A queue delivers each message AT LEAST once, in the background, long after create_order answered. So, as in
// step 12's consumer, the message is not trusted just because our own code sent it:
//  1. The body is validated. It carries only the event's ID and the tenant envelope.
//  2. The company comes from the envelope only. Its database is chosen by the tenant router, and the event is
//     read through forTenant, so row-level security shows only that company's outbox: an ID from another
//     company is "no such event", and nothing is sent.
//  3. The subscribers come from that company's own CompanyEvents object (named org:<orgId>), so an event is
//     only ever delivered inside the company that produced it.
//  4. AUTHORITY AT RUN TIME: right before sending to a subscriber, that person's CURRENT membership is read from
//     D1. Someone removed since they subscribed gets nothing more, and their subscription is deleted.
//  5. DUPLICATES ARE IGNORED: each (subscription, event) is claimed in the object before the send and recorded
//     after it. A second copy of the message, a retry, or the sweep sending an event again finds it delivered
//     and does not send it again. The webhook-id header is the event ID too, so a receiver can drop a copy.
//
// RETRY or NOT: a subscriber that did not answer (or answered 5xx/429) is retried with a growing delay, up to
// max_retries in wrangler.jsonc; the subscribers that already got it are not sent it again. 410 ends the
// subscription; 413, a redirect or a URL that now fails the check are given up on. The event itself is never
// lost: it stays in the outbox, readable with events/poll and list_recent_events.
import { currentRole } from "../identity";
import { retryDelay } from "../imports/consumer";
import { tierOf } from "../tenancy/context";
import { isTenantPart } from "../tenancy/names";
import { salesDatabaseFor } from "../tenancy/router";
import { forTenant } from "../tenant";
import { type CompanyEvents, companyEventsFor } from "./company-events";
import { matches } from "./definitions";
import { encodeEventCursor, findEvent } from "./outbox";
import { EVENTS_QUEUE, EventMessage } from "./publish";
import { postWebhook, type WebhookDeps } from "./webhook";

export interface EventDeps {
  db: D1Database; // members (the run-time authority check) and the tenant registry
  bindings: object; // the Hyperdrive bindings the tenant router picks from
  companyEvents: DurableObjectNamespace<CompanyEvents>;
  webhook: WebhookDeps;
}

export type Outcome = { kind: "ack" | "retry"; note: string };

export async function handleEventsQueue(batch: MessageBatch<unknown>, deps: EventDeps): Promise<void> {
  for (const message of batch.messages) {
    try {
      const outcome = await deliverEvent(message.body, deps);
      console.log(JSON.stringify({ event: "event_delivery", queue: EVENTS_QUEUE, message: message.id, attempt: message.attempts, ...outcome }));
      if (outcome.kind === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
      else message.ack();
    } catch (error) {
      console.error(`${EVENTS_QUEUE}: message ${message.id} failed on attempt ${message.attempts}: ${(error as Error).name}; will retry`);
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

export async function deliverEvent(raw: unknown, deps: EventDeps): Promise<Outcome> {
  const parsed = EventMessage.safeParse(raw);
  if (!parsed.success) return { kind: "ack", note: "dropped: not a valid event message" };
  const { envelope, event_id: eventId } = parsed.data;
  const orgId = envelope.orgId;
  if (!isTenantPart(orgId)) return { kind: "ack", note: "dropped: not a safe company ID" };

  const route = salesDatabaseFor(deps.bindings, await tierOf(deps.db, orgId));
  if (!route.ok) return { kind: "retry", note: "the company's sales database is not available" };
  const event = await forTenant(route.connectionString, { orgId }, (pg) => findEvent(pg, orgId, eventId), { readOnly: true });
  // Row-level security: another company's event ID does not exist here.
  if (!event) return { kind: "ack", note: "dropped: no such event in this company" };

  const objects = companyEventsFor(deps.companyEvents, { orgId });
  const subscribers = await objects.active(event.name);
  const body = JSON.stringify({
    eventId: event.event_id,
    name: event.name,
    timestamp: new Date(event.created_at).toISOString(),
    data: event.data,
    cursor: await encodeEventCursor(orgId, event.seq),
  });

  const counts = { delivered: 0, duplicates: 0, skipped: 0, removed: 0, failed: 0, retry: 0 };
  for (const subscription of subscribers) {
    if (!matches(JSON.parse(subscription.args) as { min_total?: number }, event.data)) {
      counts.skipped += 1;
      continue;
    }
    // The subscriber's authority NOW, not when they subscribed.
    if ((await currentRole(deps.db, subscription.userId, orgId)) === null) {
      await objects.removeById(subscription.id);
      counts.removed += 1;
      continue;
    }
    const claim = await objects.claim(subscription.id, event.event_id);
    if (claim === "delivered") {
      counts.duplicates += 1; // already sent: this copy is ignored
      continue;
    }
    if (claim === "in_flight") {
      counts.retry += 1; // another copy is sending it right now; look again later
      continue;
    }
    const result = await postWebhook(
      { url: subscription.url, secret: subscription.secret, subscriptionId: subscription.id, id: event.event_id, body },
      deps.webhook,
    );
    if (result.kind === "delivered") {
      await objects.finish(subscription.id, event.event_id, "delivered");
      counts.delivered += 1;
    } else if (result.kind === "gone") {
      await objects.removeById(subscription.id);
      counts.removed += 1;
    } else if (result.kind === "rejected") {
      await objects.finish(subscription.id, event.event_id, "failed");
      counts.failed += 1;
    } else {
      await objects.release(subscription.id, event.event_id);
      counts.retry += 1;
    }
  }
  const note = `${event.name} ${event.event_id}: ${counts.delivered} delivered, ${counts.duplicates} duplicate(s) ignored, ${counts.skipped} filtered out, ` +
    `${counts.removed} subscription(s) removed, ${counts.failed} given up, ${counts.retry} to retry`;
  return { kind: counts.retry > 0 ? "retry" : "ack", note };
}
