// Shared by app-role.mjs (local) and hyperdrive.mjs (production): give stockroom_app
// a new random password on one Neon branch, prove it holds no dangerous right, and
// return its connection string. Nothing here prints the string or the password.
import { randomBytes } from "node:crypto";
import pg from "pg";

export const APP_ROLE = "stockroom_app";

// The owner's URL from a git-ignored env file, checked without ever echoing it.
export function ownerUrlFromEnv(fileName) {
  const url = process.env.MIGRATION_DATABASE_URL;
  // URL.canParse never throws, so a bad value (which may hold a password) is never printed.
  if (!url || !URL.canParse(url) || !/^postgres(ql)?:$/.test(new URL(url).protocol)) {
    console.error(`MIGRATION_DATABASE_URL in ${fileName} is missing or not a postgresql:// URL. See .env.migrate.example.`);
    process.exit(1);
  }
  return url;
}

export async function resetAppRole(ownerUrl) {
  // base64url uses only letters, digits, - and _, so it is safe inside a SQL string literal.
  const password = randomBytes(32).toString("base64url");
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // Migration 0006 creates the role (without a password); this only sets one.
    const role = await client.query(
      `SELECT rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole AS too_much,
              pg_has_role(oid, 'neon_superuser', 'MEMBER') AS superuser_member
       FROM pg_roles WHERE rolname = $1`,
      [APP_ROLE],
    );
    if (role.rowCount === 0) throw new Error(`${APP_ROLE} does not exist yet. Run the migrations first.`);
    // Prove it rather than trust it: the Worker's role must hold none of these rights.
    if (role.rows[0].too_much || role.rows[0].superuser_member) {
      throw new Error(`${APP_ROLE} has a right it must not have (superuser, BYPASSRLS, CREATEDB, CREATEROLE or neon_superuser).`);
    }
    // ALTER ROLE cannot take a $1 parameter for the password, hence the literal.
    // Only the password changes: repeating NOSUPERUSER here needs superuser rights.
    await client.query(`ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD '${password}'`);
  } finally {
    await client.end();
  }

  // Same branch and database as the owner's URL, but logged in as stockroom_app.
  const appUrl = new URL(ownerUrl);
  appUrl.username = APP_ROLE;
  appUrl.password = password;
  return appUrl;
}

// Neon's pooled address for the same endpoint ("ep-x" becomes "ep-x-pooler").
export function pooled(url) {
  const copy = new URL(url);
  const [endpoint, ...rest] = copy.hostname.split(".");
  if (!endpoint.endsWith("-pooler")) copy.hostname = [`${endpoint}-pooler`, ...rest].join(".");
  return copy;
}
