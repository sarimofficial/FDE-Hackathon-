// Sets up every tenant database on one Neon branch, as the owner:
//
//   npm run db:tenants            (development branch, .env.migrate)
//   npm run db:tenants:deploy     (production branch, .env.migrate.deploy)
//
// For each dedicated database in tenant-databases.mjs: create it if missing, apply
// every migration, create its own login role if missing. Then lock CONNECT on every
// tenant database (the shared one too), so each Worker role can open only its own.
// Safe to run again: each step checks before it acts.
import pg from "pg";
import { ensureTenantRole, lockDatabase, ownerUrlFromEnv } from "./app-role-lib.mjs";
import { migrate } from "./migrate.mjs";
import { ALL, DEDICATED, onDatabase, SHARED } from "./tenant-databases.mjs";

const envFile = process.argv[2] ?? ".env.migrate";
const ownerUrl = ownerUrlFromEnv(envFile);

const client = new pg.Client({ connectionString: onDatabase(ownerUrl, SHARED.database).toString() });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();
try {
  for (const tenant of DEDICATED) {
    const found = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [tenant.database]);
    if (found.rowCount === 0) {
      // A database name cannot be a $1 parameter; it is checked in tenant-databases.mjs.
      await client.query(`CREATE DATABASE ${tenant.database}`);
      console.log(`Created database ${tenant.database}.`);
    }
  }
} finally {
  await client.end();
}

for (const tenant of DEDICATED) {
  const applied = await migrate(onDatabase(ownerUrl, tenant.database).toString(), { log: () => undefined });
  console.log(`${tenant.database}: ${applied} migration(s) applied.`);
  await ensureTenantRole(ownerUrl, tenant.role);
}
for (const tenant of ALL) {
  await lockDatabase(ownerUrl, tenant.database, tenant.role);
  console.log(`${tenant.database}: only ${tenant.role} (and the owner) may connect.`);
}
