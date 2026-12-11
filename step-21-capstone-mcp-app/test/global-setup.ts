// Runs once per `npm test`, in Node.js, before any test file.
//
// The tests need a real Postgres, not a mock: a mock cannot catch a wrong join, a missing org_id or a permission the
// app role should not have. So each run:
// 1. creates its own database, stockroom_test_<time>, on the Neon branch in .env.migrate (my development branch),
//    as the owner;
// 2. runs every migration on it, exactly as `npm run db:migrate` does;
// 3. writes three companies into it (test/fixtures.ts): the demo company, another company whose every name is
//    unmistakable (so a leak is easy to spot) and a company the write tests change;
// 4. hands the tests a connection string for stockroom_app (from .env.dev) pointed at that database, and the
//    owner's, for the checks that must look past the policies;
// 5. drops the database when the run ends (and sweeps any left over from a crashed run).
//
// In CI the same happens on a throwaway local Postgres (scripts/ci-database.mjs sets the two addresses).
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrate } from "../scripts/migrate.mjs";
import { DEMO, DEMO_COMPANY, OTHER_COMPANY, OTHER_SEED, WRITER_COMPANY, WRITER_SEED } from "./fixtures";
import { seedCompany } from "./seed";

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseUrl: string;
    // The owner on the same test database: only for the checks that must look past the policies, such as the query
    // check and planting rows for a test.
    testOwnerUrl: string;
    // Each environment's section of wrangler.jsonc (development is the top level), so tests can check that staging
    // and production share no resource (test/environments.test.ts).
    wranglerEnvironments: Record<EnvironmentName, WranglerEnvironment>;
  }
}

export type EnvironmentName = "development" | "staging" | "production";
export type WranglerEnvironment = {
  name: string;
  vars: Record<string, string>;
  kv_namespaces: { binding: string; id: string }[];
  d1_databases: { binding: string; database_name: string; database_id: string }[];
  hyperdrive: { binding: string; id: string }[];
  durable_objects: { bindings: { name: string; class_name: string }[] };
  version_metadata?: { binding: string };
  secrets?: { required: string[] };
};

// wrangler.jsonc has whole-line // comments (and no others), so removing those lines leaves plain JSON.
function wranglerEnvironments(): Record<EnvironmentName, WranglerEnvironment> {
  const text = readFileSync("wrangler.jsonc", "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const config = JSON.parse(text) as WranglerEnvironment & { env: { staging: WranglerEnvironment; production: WranglerEnvironment } };
  return { development: config, staging: config.env.staging, production: config.env.production };
}

const PREFIX = "stockroom_test_";
// The Worker role's address on the development branch, written by npm run db:app-role.
const APP_KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

function fromFile(file: string, key: string): string | undefined {
  try {
    return parseEnv(readFileSync(file, "utf8"))[key];
  } catch {
    return undefined;
  }
}

function onDatabase(url: string, database: string): string {
  const copy = new URL(url);
  copy.pathname = `/${database}`;
  return copy.toString();
}

async function asOwner<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

export default async function setup(project: TestProject) {
  const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? fromFile(".env.migrate", "MIGRATION_DATABASE_URL");
  // From the file (or CI's environment), not vitest's process.env: vitest.config.ts puts a placeholder there for the binding.
  const appUrl = process.env.TEST_APP_DATABASE_URL ?? fromFile(".env.dev", APP_KEY);
  if (!ownerUrl || !appUrl) {
    throw new Error(
      "The tests need a real Postgres. Fill MIGRATION_DATABASE_URL in .env.migrate, then run `npm run db:migrate` " +
        "and `npm run db:app-role` (which writes the Worker role's address to .env.dev).",
    );
  }

  const database = `${PREFIX}${Date.now()}`;
  await asOwner(ownerUrl, async (owner) => {
    // Sweep databases left by a run that crashed more than an hour ago. Only names this setup creates are ever
    // dropped. Best effort: Neon's own processes can hold a connection to an old database for a while, so a database
    // that cannot be dropped yet is left for a later run.
    const leftovers = await owner.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${PREFIX}%`]);
    for (const { datname } of leftovers.rows) {
      const match = /^(\d+)(_ent)?$/.exec(datname.slice(PREFIX.length));
      if (match && Date.now() - Number(match[1]) > 60 * 60 * 1000) {
        try {
          await owner.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
        } catch (error) {
          console.warn(`global-setup: could not drop the old test database ${datname} yet (${(error as { code?: string }).code ?? "error"}); a later run will try again.`);
        }
      }
    }
    // A database name cannot be a $1 parameter; it is built from a fixed prefix and a number.
    await owner.query(`CREATE DATABASE "${database}"`);
    // The same CONNECT lock as production: only the Worker role (and the owner) may open it.
    await owner.query(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE "${database}" TO stockroom_app`);
  });

  const dropDatabase = () => asOwner(ownerUrl, (owner) => owner.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`));

  try {
    const testOwnerUrl = onDatabase(ownerUrl, database);
    await migrate(testOwnerUrl, { log: () => undefined });
    await asOwner(testOwnerUrl, async (owner) => {
      const query = (sql: string, params?: unknown[]) => owner.query(sql, params);
      await seedCompany(query, DEMO_COMPANY, DEMO);
      await seedCompany(query, OTHER_COMPANY, OTHER_SEED);
      await seedCompany(query, WRITER_COMPANY, WRITER_SEED);
    });
  } catch (error) {
    await dropDatabase();
    throw error;
  }

  project.provide("testDatabaseUrl", onDatabase(appUrl, database));
  project.provide("testOwnerUrl", onDatabase(ownerUrl, database));
  project.provide("wranglerEnvironments", wranglerEnvironments());
  return async () => {
    await dropDatabase();
  };
}
