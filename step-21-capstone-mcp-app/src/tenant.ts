import { Client } from "pg";
import { inSpan } from "./observability";
import { errorKind } from "./safe-log";
import type { TenantContext } from "./tenancy/context";

// The ONLY way the tools reach the inventory database. Each call:
// 1. opens a connection (through Hyperdrive in production; a Worker may not keep a
//    connection between requests, and Hyperdrive makes a new one cheap),
// 2. starts a transaction (READ ONLY for the read tools),
// 3. sets the company for THIS transaction only, from the verified token:
//    set_config('app.tenant_id', $1, true). The `true` means "local to the
//    transaction", so when Hyperdrive hands the connection to someone else the
//    setting is already gone (book lesson 19.9),
// 4. runs the tool's queries, commits (or rolls back on any error) and closes.
//
// Row-level security (db/migrations/0007) then shows each query only the rows whose
// org_id equals app.tenant_id, and refuses to write any other. With no company set,
// current_setting returns NULL and every query sees nothing: it fails closed.
export async function forTenant<T>(
  connectionString: string,
  caller: Pick<TenantContext, "orgId">,
  work: (db: Client) => Promise<T>,
  { readOnly }: { readOnly: boolean },
): Promise<T> {
  // Step 17: one custom span per transaction (src/observability.ts), so a trace shows how long each tool spent in
  // Neon, read or write, and for which company. No SQL text and no rows go into the span.
  return inSpan("neon.transaction", { "db.system.name": "postgresql", "db.transaction.read_only": readOnly, "stockroom.org_id": caller.orgId }, () =>
    transaction(connectionString, caller, work, readOnly),
  );
}

async function transaction<T>(
  connectionString: string,
  caller: Pick<TenantContext, "orgId">,
  work: (db: Client) => Promise<T>,
  readOnly: boolean,
): Promise<T> {
  const client = new Client({ connectionString });
  let closing = false;
  // Without a listener, a connection dropped by the server becomes an unhandled
  // error that crashes the request. Once we close it ourselves, the Workers runtime
  // reports "socket has been closed": expected, so not logged.
  client.on("error", (error) => {
    // Step 16: only the error's kind, never its message (src/safe-log.ts).
    if (!closing) console.error(`Postgres connection error: ${errorKind(error)}`);
  });
  await client.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [caller.orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    closing = true;
    await client.end().catch(() => undefined);
  }
}

// Step 20: the ONE way a Stripe webhook finds its company. A webhook comes with no signed-in user, so no company can
// be set and the policies hide every billing row. This lookup sets a single setting to the ID from the VERIFIED
// event (a Checkout session ID, or a subscription ID) and the lookup policy in db/migrations/0005_billing.sql shows
// it the one row whose ID equals that setting: it can return that row's company and nothing else. It is read only,
// and the setting is local to its transaction. The caller then works for that company through forTenant() above.
const STRIPE_LOOKUPS = {
  checkout: { setting: "app.stripe_checkout", sql: "SELECT org_id FROM checkout_sessions WHERE session_id = $1" },
  subscription: { setting: "app.stripe_subscription", sql: "SELECT org_id FROM company_plan WHERE stripe_subscription_id = $1" },
} as const;

export async function companyForStripe(connectionString: string, kind: keyof typeof STRIPE_LOOKUPS, stripeId: string): Promise<string | null> {
  const lookup = STRIPE_LOOKUPS[kind];
  return inSpan("neon.transaction", { "db.system.name": "postgresql", "db.transaction.read_only": true, "stockroom.lookup": kind }, async () => {
    const client = new Client({ connectionString });
    let closing = false;
    client.on("error", (error) => {
      if (!closing) console.error(`Postgres connection error: ${errorKind(error)}`);
    });
    await client.connect();
    try {
      await client.query("BEGIN READ ONLY");
      try {
        await client.query("SELECT set_config($1, $2, true)", [lookup.setting, stripeId]);
        const rows = (await client.query<{ org_id: string }>(lookup.sql, [stripeId])).rows;
        await client.query("COMMIT");
        // Exactly one company, or none: two rows would mean the lookup is not narrow, so it answers nothing.
        return rows.length === 1 ? rows[0]!.org_id : null;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    } finally {
      closing = true;
      await client.end().catch(() => undefined);
    }
  });
}
