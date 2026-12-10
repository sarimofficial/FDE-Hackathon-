// CompanyEvents: one Durable Object per company (step 15), holding that company's event subscriptions and the
// record of which event each subscription has already received.
//
// Why one object per COMPANY and not each person's UserState (step 11): an event belongs to the whole company
// (sales.threshold_reached is not one person's), so delivering it means "every subscriber in this company".
// With one object per company that is one read of one object. With per-person objects the consumer would first
// need a list of who has subscribed, which is itself company-wide state that would have to live somewhere.
// The price: this object holds every member's subscriptions, so the code (not the object's name) must keep
// one member from seeing or removing another's; every method that touches one subscription matches the user
// ID from the verified caller. NOTES.md explains the trade-off.
//
// The name comes only from the verified company (org:<orgId>, src/tenancy/names.ts), never from tool input,
// so two companies never share an object. Its storage calls are synchronous SQL, so a claim cannot race:
// two copies of the same queue message cannot both win the right to send the same event to the same subscriber.
//
// Neon stays the source of truth for the events themselves (the outbox). This object keeps only who wants them
// and what was sent; an alarm clears expired subscriptions and old delivery records.
import { DurableObject } from "cloudflare:workers";
import { companyObjectName } from "../tenancy/names";
import type { TenantContext } from "../tenancy/context";

export const MAX_SUBSCRIPTIONS_PER_PERSON = 10;
export const MAX_SUBSCRIPTIONS_PER_COMPANY = 50;
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // a subscription lasts a week unless refreshed
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 1000;
const DELIVERY_RECORD_MS = 7 * 24 * 60 * 60 * 1000; // delivery records older than this are cleared
const CLAIM_MS = 60 * 1000; // a send that never reported back stops blocking after a minute
const CLEANUP_EVERY_MS = 24 * 60 * 60 * 1000;

// What makes a subscription one subscription: the person, the URL, the event and its arguments.
export interface SubscriptionKey {
  userId: string;
  url: string;
  name: string;
  args: string; // canonical JSON (src/events/definitions.ts canonicalArguments)
}

export interface Subscription extends SubscriptionKey {
  id: string;
  secret: string;
  createdAt: number;
  expiresAt: number;
}

export type SaveResult = { ok: true; subscription: Subscription; created: boolean } | { ok: false; reason: "person_limit" | "company_limit" };
export type Claim = "claimed" | "delivered" | "in_flight";

interface Row extends Record<string, SqlStorageValue> {
  id: string;
  user_id: string;
  url: string;
  name: string;
  args: string;
  secret: string;
  created_at: number;
  expires_at: number;
}

const asSubscription = (row: Row): Subscription => ({
  id: row.id,
  userId: row.user_id,
  url: row.url,
  name: row.name,
  args: row.args,
  secret: row.secret,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export class CompanyEvents extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, url TEXT NOT NULL, name TEXT NOT NULL, " +
          "args TEXT NOT NULL, secret TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, UNIQUE (user_id, url, name, args))",
      );
      // state: sending (claimed, not yet confirmed), delivered, or failed (given up: never sent again).
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS deliveries (subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, state TEXT NOT NULL, " +
          "at INTEGER NOT NULL, PRIMARY KEY (subscription_id, event_id))",
      );
    });
  }

  // ---------- subscriptions ----------

  find(key: SubscriptionKey): Subscription | null {
    const rows = this.ctx.storage.sql
      .exec<Row>("SELECT * FROM subscriptions WHERE user_id = ? AND url = ? AND name = ? AND args = ?", key.userId, key.url, key.name, key.args)
      .toArray();
    return rows[0] ? asSubscription(rows[0]) : null;
  }

  // Creates the subscription, or refreshes it (new secret and expiry, same ID) if the same person already has it.
  async save(key: SubscriptionKey, secret: string, ttlMs: number): Promise<SaveResult> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM subscriptions WHERE expires_at <= ?", now);
    const expiresAt = now + ttlMs;
    const existing = this.find(key);
    if (existing) {
      sql.exec("UPDATE subscriptions SET secret = ?, expires_at = ? WHERE id = ?", secret, expiresAt, existing.id);
      return { ok: true, subscription: { ...existing, secret, expiresAt }, created: false };
    }
    const mine = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?", key.userId).one().n;
    if (mine >= MAX_SUBSCRIPTIONS_PER_PERSON) return { ok: false, reason: "person_limit" };
    const all = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM subscriptions").one().n;
    if (all >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, reason: "company_limit" };
    const subscription: Subscription = { ...key, id: crypto.randomUUID(), secret, createdAt: now, expiresAt };
    sql.exec(
      "INSERT INTO subscriptions (id, user_id, url, name, args, secret, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      subscription.id,
      key.userId,
      key.url,
      key.name,
      key.args,
      secret,
      now,
      expiresAt,
    );
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + CLEANUP_EVERY_MS);
    return { ok: true, subscription, created: true };
  }

  // Removes the caller's OWN subscription (the key carries the verified user ID). True if there was one.
  remove(key: SubscriptionKey): boolean {
    const found = this.find(key);
    if (!found) return false;
    this.removeById(found.id);
    return true;
  }

  // For the consumer: a subscription whose receiver said 410, or whose person left the company.
  removeById(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscription_id = ?", id);
  }

  // Every live subscription to one event, for the consumer to deliver to.
  active(name: string): Subscription[] {
    return this.ctx.storage.sql
      .exec<Row>("SELECT * FROM subscriptions WHERE name = ? AND expires_at > ? ORDER BY created_at", name, Date.now())
      .toArray()
      .map(asSubscription);
  }

  // ---------- deliveries: each event at most once per subscription ----------

  // Before sending: take the right to send this event to this subscription. "delivered" means it was already
  // sent (or given up on), so this copy is a duplicate and is ignored. Synchronous: no two callers both win.
  claim(subscriptionId: string, eventId: string): Claim {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const row = sql
      .exec<{ state: string; at: number }>("SELECT state, at FROM deliveries WHERE subscription_id = ? AND event_id = ?", subscriptionId, eventId)
      .toArray()[0];
    if (row && row.state !== "sending") return "delivered";
    if (row && now - row.at < CLAIM_MS) return "in_flight";
    sql.exec(
      "INSERT INTO deliveries (subscription_id, event_id, state, at) VALUES (?, ?, 'sending', ?) " +
        "ON CONFLICT (subscription_id, event_id) DO UPDATE SET state = 'sending', at = excluded.at",
      subscriptionId,
      eventId,
      now,
    );
    return "claimed";
  }

  // After sending: delivered (or given up on, which is never retried either).
  finish(subscriptionId: string, eventId: string, state: "delivered" | "failed"): void {
    this.ctx.storage.sql.exec("UPDATE deliveries SET state = ?, at = ? WHERE subscription_id = ? AND event_id = ?", state, Date.now(), subscriptionId, eventId);
  }

  // A send that failed but may work later: let the next attempt claim it again.
  release(subscriptionId: string, eventId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscription_id = ? AND event_id = ? AND state = 'sending'", subscriptionId, eventId);
  }

  // ---------- alarm ----------

  // Daily: drops expired subscriptions and delivery records older than a week. Safe to run twice.
  async alarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE at < ?", now - DELIVERY_RECORD_MS);
    const left = this.ctx.storage.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM subscriptions) + (SELECT COUNT(*) FROM deliveries) AS n").one().n;
    if (left > 0) await this.ctx.storage.setAlarm(now + CLEANUP_EVERY_MS);
  }
}

// The object for one company. The name comes only from the verified tenant context or a checked envelope.
export function companyEventsFor(namespace: DurableObjectNamespace<CompanyEvents>, ctx: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyEvents> {
  return namespace.get(namespace.idFromName(companyObjectName(ctx)));
}
