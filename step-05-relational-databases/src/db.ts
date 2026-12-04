import { Client } from "pg";

// One Postgres connection per piece of work, opened and closed inside the request.
// A Worker may not keep a connection between requests (Neon and Cloudflare both say
// so), and step 06 swaps this connection string for Hyperdrive's without changing
// any query.
//
// The Worker connects as stockroom_app, a role that can only SELECT (see
// scripts/app-role.mjs), so even a bug in a query cannot change data.
export async function withDb<T>(connectionString: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  let closing = false;
  // Without a listener, a connection dropped by the server becomes an unhandled
  // error that crashes the request. With it, the error is logged and the query
  // that was waiting fails normally. Once we close the connection ourselves,
  // the Workers runtime reports "socket has been closed": expected, so not logged.
  client.on("error", (error) => {
    if (!closing) console.error("Postgres connection error:", error.message);
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    await client.end().catch(() => undefined);
  }
}
