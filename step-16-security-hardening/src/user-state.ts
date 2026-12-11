// UserState: one Durable Object per signed-in person in one company (step 11).
//
// It holds the two things that must be exact and cannot live in the stateless Worker:
//   1. a draft order built over several tool calls, and
//   2. a per-person rate limit for write tools (20 calls in any 60 seconds), and (step 16) one for reads (120 a minute),
//   3. (step 16) the confirmation nonces already spent, so a sealed confirmation works only once (src/confirm.ts).
//
// Every request for one name reaches this one object, and its storage calls here are
// synchronous SQL, so two calls can never both read a stale count: the limit cannot be
// slipped past by parallel calls. The object is named from the verified company and person
// (src/tenancy/names.ts), never from tool input, so people never share an object.
//
// Neon stays the source of truth for orders. This object only keeps short-lived state;
// an alarm clears a draft nobody has touched for a day.
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName } from "./tenancy/names";
import type { TenantContext } from "./tenancy/context";

export const RATE_LIMIT = 20; // write-tool calls ...
export const RATE_WINDOW_MS = 60_000; // ... per rolling minute
export const READ_RATE_LIMIT = 120; // step 16: read-tool, tasks/get and events/poll calls per rolling minute
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // an untouched draft is cleared after a day
export const MAX_DRAFT_LINES = 20; // the same ceiling as create_order
const SUBMIT_LOCK_MS = 60_000; // a submit that never finished stops blocking after a minute

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface Draft {
  customer_email: string | null;
  order_date: string | null;
  items: DraftLine[];
  updated_at: number;
}

// first (step 16): this is the first refusal of its kind in the current window. Only that one is written to the
// audit log (in Neon); the rest of a flood is counted in the Worker log, so refused calls never load the database.
export type RateVerdict = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number; first: boolean };
export type AddResult = { ok: true; draft: Draft } | { ok: false; message: string };
export type SubmitStart = { ok: true; draft: Draft } | { ok: false; reason: "empty" | "busy" };

interface DraftRow extends Record<string, SqlStorageValue> {
  customer_email: string | null;
  order_date: string | null;
  items: string;
  updated_at: number;
  submitting_since: number | null;
}

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs before any request is served, so no method sees a missing table.
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS calls (at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS reads (at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS spent_confirmations (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS refusals (kind TEXT PRIMARY KEY, at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS draft (id INTEGER PRIMARY KEY CHECK (id = 1), customer_email TEXT, order_date TEXT, " +
          "items TEXT NOT NULL, updated_at INTEGER NOT NULL, submitting_since INTEGER)",
      );
    });
  }

  // ---------- Rate limit ----------

  // Called at the start of every write tool. Counts this call if it is allowed. The whole
  // method is synchronous SQL (no await), so the object handles one call at a time here.
  takeWriteSlot(): RateVerdict {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM calls WHERE at <= ?", now - RATE_WINDOW_MS);
    const { count, oldest } = sql.exec<{ count: number; oldest: number | null }>("SELECT COUNT(*) AS count, MIN(at) AS oldest FROM calls").one();
    if (count >= RATE_LIMIT) {
      const wait = Math.ceil(((oldest ?? now) + RATE_WINDOW_MS - now) / 1000);
      return { ok: false, retryAfterSeconds: Math.max(1, wait), first: this.firstRefusal("write", now) };
    }
    sql.exec("INSERT INTO calls (at) VALUES (?)", now);
    return { ok: true, remaining: RATE_LIMIT - count - 1 };
  }

  // Step 16: true for the first refusal of this kind in a window, false for the rest of it.
  private firstRefusal(kind: "write" | "read", now: number): boolean {
    const sql = this.ctx.storage.sql;
    const last = sql.exec<{ at: number }>("SELECT at FROM refusals WHERE kind = ?", kind).toArray()[0]?.at;
    if (last !== undefined && last > now - RATE_WINDOW_MS) return false;
    sql.exec("INSERT INTO refusals (kind, at) VALUES (?, ?) ON CONFLICT (kind) DO UPDATE SET at = excluded.at", kind, now);
    return true;
  }

  // Step 16: the same for reads, with its own counter and a higher ceiling. Reads are cheap one by one, but a
  // script that reads in a loop uses up the shared daily limits of Neon and Hyperdrive for every company.
  takeReadSlot(): RateVerdict {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM reads WHERE at <= ?", now - RATE_WINDOW_MS);
    const { count, oldest } = sql.exec<{ count: number; oldest: number | null }>("SELECT COUNT(*) AS count, MIN(at) AS oldest FROM reads").one();
    if (count >= READ_RATE_LIMIT) {
      const wait = Math.ceil(((oldest ?? now) + RATE_WINDOW_MS - now) / 1000);
      return { ok: false, retryAfterSeconds: Math.max(1, wait), first: this.firstRefusal("read", now) };
    }
    sql.exec("INSERT INTO reads (at) VALUES (?)", now);
    return { ok: true, remaining: READ_RATE_LIMIT - count - 1 };
  }

  // ---------- Confirmations (step 16) ----------

  // Spends a confirmation's nonce: true the first time, false ever after (until it would have expired anyway).
  // Synchronous SQL in one object per person, so two parallel calls with the same confirmation cannot both win.
  redeemConfirmation(nonce: string, expiresAt: number): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM spent_confirmations WHERE expires_at < ?", Date.now());
    const seen = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM spent_confirmations WHERE nonce = ?", nonce).one().n;
    if (seen > 0) return false;
    sql.exec("INSERT INTO spent_confirmations (nonce, expires_at) VALUES (?, ?)", nonce, expiresAt);
    return true;
  }

  // ---------- Draft order ----------

  private readDraft(): DraftRow | null {
    const rows = this.ctx.storage.sql.exec<DraftRow>("SELECT customer_email, order_date, items, updated_at, submitting_since FROM draft WHERE id = 1").toArray();
    return rows[0] ?? null;
  }

  private asDraft(row: DraftRow): Draft {
    return { customer_email: row.customer_email, order_date: row.order_date, items: JSON.parse(row.items) as DraftLine[], updated_at: row.updated_at };
  }

  private save(draft: { customer_email: string | null; order_date: string | null; items: DraftLine[] }): Draft {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO draft (id, customer_email, order_date, items, updated_at, submitting_since) VALUES (1, ?, ?, ?, ?, NULL) " +
        "ON CONFLICT(id) DO UPDATE SET customer_email = excluded.customer_email, order_date = excluded.order_date, " +
        "items = excluded.items, updated_at = excluded.updated_at, submitting_since = NULL",
      draft.customer_email,
      draft.order_date,
      JSON.stringify(draft.items),
      now,
    );
    // One alarm per object: a day after the latest change. Changing the draft moves it.
    void this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ...draft, updated_at: now };
  }

  viewDraft(): Draft | null {
    const row = this.readDraft();
    return row ? this.asDraft(row) : null;
  }

  // Adds a line (or more of a product already in the draft) and may set the customer and date.
  addToDraft(change: { product: string; quantity: number; customer_email?: string; order_date?: string }): AddResult {
    const row = this.readDraft();
    const current = row ? this.asDraft(row) : { customer_email: null, order_date: null, items: [] as DraftLine[] };
    if (row?.submitting_since && Date.now() - row.submitting_since < SUBMIT_LOCK_MS) {
      return { ok: false, message: "The draft is being submitted right now. Wait a moment, then view_draft." };
    }
    const items = current.items.map((line) => ({ ...line }));
    const existing = items.find((line) => line.product.toLowerCase() === change.product.toLowerCase());
    if (existing) {
      existing.quantity += change.quantity;
      if (existing.quantity > 1000) return { ok: false, message: `"${existing.product}" would be ${existing.quantity}; at most 1000 per line.` };
    } else {
      if (items.length >= MAX_DRAFT_LINES) return { ok: false, message: `The draft already has ${MAX_DRAFT_LINES} lines, the most one order can hold.` };
      items.push({ product: change.product, quantity: change.quantity });
    }
    const draft = this.save({
      customer_email: change.customer_email ?? current.customer_email,
      order_date: change.order_date ?? current.order_date,
      items,
    });
    return { ok: true, draft };
  }

  clearDraft(): void {
    this.ctx.storage.sql.exec("DELETE FROM draft WHERE id = 1");
    void this.ctx.storage.deleteAlarm();
  }

  // Step 1 of submitting: marks the draft as "being submitted" so two parallel submit_draft
  // calls cannot both place the order. The caller then saves the order in Neon and calls
  // clearDraft() on success, or releaseSubmit() on failure so the draft stays usable.
  startSubmit(): SubmitStart {
    const row = this.readDraft();
    if (!row || JSON.parse(row.items).length === 0) return { ok: false, reason: "empty" };
    const now = Date.now();
    if (row.submitting_since && now - row.submitting_since < SUBMIT_LOCK_MS) return { ok: false, reason: "busy" };
    this.ctx.storage.sql.exec("UPDATE draft SET submitting_since = ? WHERE id = 1", now);
    return { ok: true, draft: this.asDraft(row) };
  }

  releaseSubmit(): void {
    this.ctx.storage.sql.exec("UPDATE draft SET submitting_since = NULL WHERE id = 1");
  }

  // ---------- Alarm ----------

  // Runs a day after the last change, even if the object was evicted from memory in the
  // meantime (an idle object costs nothing; its storage stays and the alarm wakes it).
  // Alarms run at least once, so this is safe to run twice: it only deletes a stale draft.
  async alarm(): Promise<void> {
    const row = this.readDraft();
    if (!row) return;
    const dueAt = row.updated_at + DRAFT_TTL_MS;
    if (Date.now() >= dueAt) {
      this.ctx.storage.sql.exec("DELETE FROM draft WHERE id = 1");
    } else {
      await this.ctx.storage.setAlarm(dueAt); // touched since this alarm was set: wait again
    }
  }
}

// The object for one person in one company. The name comes only from the verified tenant
// context, never from tool input, so two companies never share an object even when a user
// ID repeats.
export function userStateFor(namespace: DurableObjectNamespace<UserState>, caller: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return namespace.get(namespace.idFromName(tenantObjectName(caller)));
}
