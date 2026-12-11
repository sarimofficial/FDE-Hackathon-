// Shared by the database scripts: make sure a Worker login role exists with no
// dangerous right, give it a new random password on one Neon branch, and return its
// connection string. Nothing here prints the string or the password.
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

async function asOwner(ownerUrl, work) {
  const client = new pg.Client({ connectionString: ownerUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Creates a dedicated tenant's login role if it is missing (stockroom_app itself is
// made by migration 0001), with the same group rights as stockroom_app: read the
// inventory tables and write what the tools write. Roles belong to the whole branch, so these group rights
// would reach every database on it; what keeps each role in its own database is the
// CONNECT lock in lockDatabase below.
export async function ensureTenantRole(ownerUrl, role) {
  await asOwner(ownerUrl, async (client) => {
    const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    // The name is checked in tenant-databases.mjs; CREATE ROLE cannot take a $1.
    if (exists.rowCount === 0) await client.query(`CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await client.query(`GRANT stockroom_reader, stockroom_writer TO ${role}`);
  });
}

// Only the database's owner and its own login role may connect to it.
export async function lockDatabase(ownerUrl, database, role) {
  await asOwner(ownerUrl, async (client) => {
    await client.query(`REVOKE CONNECT ON DATABASE ${database} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
  });
}

export async function resetAppRole(ownerUrl, role = APP_ROLE) {
  // base64url uses only letters, digits, - and _, so it is safe inside a SQL string literal.
  const password = randomBytes(32).toString("base64url");
  await asOwner(ownerUrl, async (client) => {
    const found = await client.query(
      `SELECT rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole AS too_much,
              pg_has_role(oid, 'neon_superuser', 'MEMBER') AS superuser_member
       FROM pg_roles WHERE rolname = $1`,
      [role],
    );
    if (found.rowCount === 0) throw new Error(`${role} does not exist yet. Run the migrations (and npm run db:tenants) first.`);
    // Prove it rather than trust it: a Worker's role must hold none of these rights.
    if (found.rows[0].too_much || found.rows[0].superuser_member) {
      throw new Error(`${role} has a right it must not have (superuser, BYPASSRLS, CREATEDB, CREATEROLE or neon_superuser).`);
    }
    // ALTER ROLE cannot take a $1 parameter for the password, hence the literal.
    // Only the password changes: repeating NOSUPERUSER here needs superuser rights.
    await client.query(`ALTER ROLE ${role} WITH LOGIN PASSWORD '${password}'`);
  });

  // Same branch and database as the owner's URL, but logged in as the role.
  const appUrl = new URL(ownerUrl);
  appUrl.username = role;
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
