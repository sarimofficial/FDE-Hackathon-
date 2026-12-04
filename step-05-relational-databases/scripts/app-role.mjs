// Creates (or resets) stockroom_app, the login role the Worker connects as, and
// hands its connection string over without ever printing it.
//
//   npm run db:app-role            writes DATABASE_URL into .dev.vars (local runs)
//   npm run db:app-role -- --wrangler   pipes DATABASE_URL into `wrangler secret put`
//
// Why a role made with SQL: roles made in the Neon console join neon_superuser,
// which is far more than a Worker needs. stockroom_app only gets stockroom_reader,
// a NOLOGIN group role that the migrations give SELECT on the sales tables.
//
// Each run sets a NEW random password for stockroom_app on that Neon branch, so
// the old DATABASE_URL for the same branch stops working.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

const APP_ROLE = "stockroom_app";
const GROUP_ROLE = "stockroom_reader";
const DEV_VARS = fileURLToPath(new URL("../.dev.vars", import.meta.url));

const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!ownerUrl) {
  console.error("MIGRATION_DATABASE_URL is not set. Copy .env.migrate.example to .env.migrate and fill it in.");
  process.exit(1);
}
// URL.canParse never throws, so a bad value is never echoed (it may hold a password).
if (!URL.canParse(ownerUrl) || !/^postgres(ql)?:$/.test(new URL(ownerUrl).protocol)) {
  console.error("MIGRATION_DATABASE_URL is not a postgresql:// URL. Paste Neon's 'Copy snippet' value after the = sign, on one line.");
  process.exit(1);
}

// base64url uses only letters, digits, - and _, so it is safe inside a SQL string literal.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();
try {
  const group = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [GROUP_ROLE]);
  if (group.rowCount === 0) {
    throw new Error(`${GROUP_ROLE} does not exist yet. Run npm run db:migrate first.`);
  }
  const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [APP_ROLE]);
  // CREATE ROLE cannot take a $1 parameter for the password, hence the literal.
  const verb = existing.rowCount === 0 ? "CREATE" : "ALTER";
  await client.query(`${verb} ROLE ${APP_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}'`);
  await client.query(`GRANT ${GROUP_ROLE} TO ${APP_ROLE}`);
} finally {
  await client.end();
}

// Same branch and database as the owner's URL, but as stockroom_app and through
// Neon's pooled address, which suits a Worker's many short connections.
const appUrl = new URL(ownerUrl);
appUrl.username = APP_ROLE;
appUrl.password = password;
const [endpoint, ...rest] = appUrl.hostname.split(".");
if (!endpoint.endsWith("-pooler")) appUrl.hostname = [`${endpoint}-pooler`, ...rest].join(".");
const databaseUrl = appUrl.toString();

if (process.argv.includes("--wrangler")) {
  // One fixed command string (npx needs a shell on Windows); the secret travels on
  // stdin, never on the command line, where other programs could see it.
  const result = spawnSync("npx wrangler secret put DATABASE_URL", {
    input: databaseUrl,
    stdio: ["pipe", "inherit", "inherit"],
    shell: true,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
  console.log(`${APP_ROLE} is ready, and DATABASE_URL is set as a Worker secret (not shown).`);
} else {
  let vars = "";
  try {
    vars = await readFile(DEV_VARS, "utf8");
  } catch {
    // No .dev.vars yet: start a new one.
  }
  const lines = vars.split(/\r?\n/).filter((line) => line !== "" && !line.startsWith("DATABASE_URL="));
  lines.push(`DATABASE_URL=${databaseUrl}`);
  await writeFile(DEV_VARS, `${lines.join("\n")}\n`);
  console.log(`${APP_ROLE} is ready, and DATABASE_URL is written to .dev.vars (not shown).`);
}
