import { Client } from "pg";
import { inSpan } from "./observability";
import { errorKind } from "./safe-log";
import type { TenantContext } from "./tenancy/context";

// The ONLY way the tools reach the sales database. Each call:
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
