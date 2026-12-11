// Step 17: gets the throwaway Postgres of a CI run ready for `npm test` (.github/workflows/step-17-ci.yml).
//
// On my machine the tests use my Neon development branch, where `npm run db:app-role` and `npm run db:tenants`
// have already made the Worker's roles. A CI run starts from an empty Postgres container (pgvector's image, so
// the vector extension is there), so this script makes the same roles, then writes .env.dev with each Worker
// role's address, the file test/global-setup.ts reads. Nothing here is a secret worth keeping: the container
// and its passwords exist only for the length of one CI run, and no GitHub secret is needed.
//
//   MIGRATION_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres node scripts/ci-database.mjs
//
// The container's postgres user is a superuser, so (like neondb_owner on Neon, which has BYPASSRLS) it sees past
// row-level security: the query check in test/data-matrix.test.ts needs exactly that. neon_superuser does not
// exist outside Neon, so an empty stand-in is made, and test/server.test.ts's check that stockroom_app is not a
// member of it still means something.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import pg from "pg";

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!ownerUrl || !URL.canParse(ownerUrl)) {
  console.error("Set MIGRATION_DATABASE_URL to the CI Postgres (postgresql://postgres:postgres@localhost:5432/postgres).");
  process.exit(1);
}
const host = new URL(ownerUrl).hostname;
if (host !== "localhost" && host !== "127.0.0.1") {
  // A guard, so this is never pointed at Neon by mistake: it creates roles and sets their passwords.
  console.error(`ci-database.mjs only prepares a local CI database, not ${host}.`);
  process.exit(1);
}

const ROLES = ["stockroom_app", "stockroom_enterprise_app"];
const passwords = Object.fromEntries(ROLES.map((role) => [role, randomBytes(24).toString("base64url")]));

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  const exists = async (role) => (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount > 0;
  if (!(await exists("neon_superuser"))) await client.query("CREATE ROLE neon_superuser NOLOGIN");
  // The migrations make these two too (if missing); made here first so the Worker roles can join them now.
  if (!(await exists("stockroom_reader"))) await client.query("CREATE ROLE stockroom_reader NOLOGIN");
  if (!(await exists("stockroom_writer"))) await client.query("CREATE ROLE stockroom_writer NOLOGIN NOBYPASSRLS");
  for (const role of ROLES) {
    if (!(await exists(role))) await client.query(`CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    // A role name cannot be a $1 parameter; the names are the fixed ones above, and the password is quoted by Postgres.
    const literal = (await client.query("SELECT quote_literal($1) AS q", [passwords[role]])).rows[0].q;
    await client.query(`ALTER ROLE ${role} WITH PASSWORD ${literal}`);
    await client.query(`GRANT stockroom_reader, stockroom_writer TO ${role}`);
  }
} finally {
  await client.end();
}

const addressOf = (role, database) => {
  const url = new URL(ownerUrl);
  url.username = role;
  url.password = passwords[role];
  url.pathname = `/${database}`;
  return url.toString();
};
writeFileSync(
  ".env.dev",
  [
    "# Written by scripts/ci-database.mjs for one CI run. Never committed (.gitignore).",
    `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=${addressOf("stockroom_app", "postgres")}`,
    `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE=${addressOf("stockroom_enterprise_app", "stockroom_enterprise")}`,
    "",
  ].join("\n"),
);
console.log(`ci-database: roles ${ROLES.join(", ")} ready on ${host}; .env.dev written.`);
