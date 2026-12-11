// UserState: one Durable Object per signed-in person in one company.
//
// It holds the things that must be exact and cannot live in the stateless Worker:
//   1. a per-person rate limit for write tools (20 calls in any 60 seconds) and one for reads (120 a minute),
//   2. the confirmation nonces already spent, so a sealed confirmation works only once (src/confirm.ts).
//
// Every request for one name reaches this one object, and its storage calls here are
// synchronous SQL, so two calls can never both read a stale count: the limit cannot be
// slipped past by parallel calls. The object is named from the verified company and person
// (src/tenancy/names.ts), never from tool input, so people never share an object.
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName } from "./tenancy/names";
import type { TenantContext } from "./tenancy/context";

export const RATE_LIMIT = 20; // write-tool calls ...
export const RATE_WINDOW_MS = 60_000; // ... per rolling minute
export const READ_RATE_LIMIT = 120; // read-tool calls per rolling minute

// first (step 16): this is the first refusal of its kind in the current window. Only that one is written to the
// audit log (in Neon); the rest of a flood is counted in the Worker log, so refused calls never load the database.
export type RateVerdict = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number; first: boolean };

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs before any request is served, so no method sees a missing table.
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS calls (at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS reads (at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS spent_confirmations (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS refusals (kind TEXT PRIMARY KEY, at INTEGER NOT NULL)");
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
}

// The object for one person in one company. The name comes only from the verified tenant
// context, never from tool input, so two companies never share an object even when a user
// ID repeats.
export function userStateFor(namespace: DurableObjectNamespace<UserState>, caller: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return namespace.get(namespace.idFromName(tenantObjectName(caller)));
}
