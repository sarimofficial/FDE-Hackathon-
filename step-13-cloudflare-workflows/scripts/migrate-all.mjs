// Applies the same numbered migrations to EVERY tenant database on one Neon branch:
// the shared one and each dedicated one (scripts/tenant-databases.mjs).
//
//   npm run db:migrate:all            (development branch, .env.migrate)
//   npm run db:migrate:all:deploy     (production branch, .env.migrate.deploy)
//
// Each database keeps its own schema_migrations log, so the report shows where every
// database stands. A dedicated database that does not exist yet is reported, not
// created: npm run db:tenants creates it.
import pg from "pg";
import { ownerUrlFromEnv } from "./app-role-lib.mjs";
import { migrate } from "./migrate.mjs";
import { ALL, onDatabase, SHARED } from "./tenant-databases.mjs";

const envFile = process.argv[2] ?? ".env.migrate";
const ownerUrl = ownerUrlFromEnv(envFile);

const client = new pg.Client({ connectionString: onDatabase(ownerUrl, SHARED.database).toString() });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();
const { rows } = await client.query("SELECT datname FROM pg_database");
await client.end();
const existing = new Set(rows.map((row) => row.datname));

let missing = 0;
for (const tenant of ALL) {
  if (!existing.has(tenant.database)) {
    console.log(`${tenant.database}: does not exist on this branch yet. Run npm run db:tenants first.`);
    missing++;
    continue;
  }
  const url = onDatabase(ownerUrl, tenant.database).toString();
  const applied = await migrate(url, { log: () => undefined });
  const versions = new pg.Client({ connectionString: url });
  await versions.connect();
  const latest = await versions.query("SELECT max(filename) AS latest, count(*)::int AS total FROM public.schema_migrations");
  await versions.end();
  console.log(`${tenant.database}: ${applied} applied now, ${latest.rows[0].total} in total, latest ${latest.rows[0].latest}.`);
}
if (missing > 0) process.exit(1);
