// Step 18: give staging its OWN test companies, and nothing of production's.
//
//   npm run staging:setup
//
// The staging Neon branch was made from step 17's branch, so at first it held copies of the real companies' rows.
// This script:
//   1. creates two test users on the staging Worker (sign-up through its own API, like the sign-in page does), with
//      generated passwords kept in the git-ignored .env.staging-users (and, for CI, in GitHub secrets). Each
//      sign-up makes the user's own company (src/auth.ts). One company stays on the shared tier; the other is
//      registered on the dedicated tier, so staging tests both kinds of tenant like production has.
//   2. deletes, on BOTH staging databases, every row whose org_id is not a staging company (or the demo data the
//      seed copies from). So no production company's data or settings remain on staging.
//   3. copies the demo sales into each test company (scripts/seed-my-company.mjs) and puts "ENT " in front of the
//      enterprise company's customer names, so a leak between the two is easy to see (scripts/staging-isolation.mjs).
//   4. loads the policies for search (scripts/embed.mjs).
// Safe to run again: each part checks before it acts.
//
// It refuses to run unless .env.migrate.staging points at a different Neon host from .env.migrate.deploy.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { STAGING_URL } from "./staging-auth.mjs";
import { ALL, DEDICATED, onDatabase } from "./tenant-databases.mjs";

const here = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const wrangler = here("node_modules/wrangler/bin/wrangler.js");
const USERS_FILE = here(".env.staging-users");
const DEMO = "demo";

function envValue(file, key) {
  if (!existsSync(file)) return undefined;
  return new RegExp(`^${key}=(.*)$`, "m").exec(readFileSync(file, "utf8"))?.[1]?.trim().replace(/^"|"$/g, "");
}

// ---------- 0. the two databases are not the same ----------
const stagingOwner = envValue(here(".env.migrate.staging"), "MIGRATION_DATABASE_URL");
const productionOwner = envValue(here(".env.migrate.deploy"), "MIGRATION_DATABASE_URL");
if (!stagingOwner || !URL.canParse(stagingOwner)) throw new Error("No MIGRATION_DATABASE_URL in .env.migrate.staging.");
if (productionOwner && URL.canParse(productionOwner) && new URL(productionOwner).hostname === new URL(stagingOwner).hostname) {
  throw new Error(".env.migrate.staging points at production's Neon branch. Refusing.");
}

// ---------- 1. test users and their companies ----------
const USERS = [
  { key: "STAGING_SHARED", name: "Staging Shared", tier: "shared" },
  { key: "STAGING_ENTERPRISE", name: "Staging Enterprise", tier: "dedicated", binding: DEDICATED[0].binding },
];
let usersFile = existsSync(USERS_FILE) ? readFileSync(USERS_FILE, "utf8") : "# Staging test users (scripts/staging-setup.mjs). Never commit. Staging only.\n";
for (const user of USERS) {
  user.email = envValue(USERS_FILE, `${user.key}_EMAIL`) ?? `${user.key.toLowerCase().replace("_", "-")}@stockroom.test`;
  user.password = envValue(USERS_FILE, `${user.key}_PASSWORD`);
  if (!user.password) {
    user.password = randomBytes(24).toString("base64url");
    usersFile += `${user.key}_EMAIL=${user.email}\n${user.key}_PASSWORD=${user.password}\n`;
  }
}
writeFileSync(USERS_FILE, usersFile);

for (const user of USERS) {
  const res = await fetch(`${STAGING_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: STAGING_URL },
    body: JSON.stringify({ name: user.name, email: user.email, password: user.password }),
  });
  const text = await res.text();
  if (res.ok) console.log(`Created the staging user ${user.email}.`);
  else if (/already exists/i.test(text)) console.log(`${user.email} already exists.`);
  else throw new Error(`Sign-up of ${user.email} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
}

function d1(sql) {
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", "learn-mcp-step-20-staging-auth", "--remote", "--env", "staging", "--json", "--command", sql], {
    encoding: "utf8",
    shell: false,
    // .env.ai's CLOUDFLARE_ACCOUNT_ID is the Workers AI account, not this Worker's: Wrangler must not use it.
    env: wranglerEnv(),
  });
  // On Windows, Wrangler sometimes crashes while exiting (a libuv assertion) AFTER printing its answer, so a
  // complete JSON answer counts even when the exit code is not 0.
  try {
    const parsed = JSON.parse(result.stdout);
    if (parsed[0]?.success) return parsed[0].results ?? [];
  } catch {}
  throw new Error(`D1 failed: ${result.stdout.slice(0, 300)} ${result.stderr.slice(0, 300)}`);
}

for (const user of USERS) {
  // Emails are ours (a fixed pattern), so they are safe inside the quotes.
  const [row] = d1(`SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN "user" u ON u.id = m.userId WHERE u.email = '${user.email}' ORDER BY o.createdAt LIMIT 1`);
  if (!row) throw new Error(`No company for ${user.email}.`);
  user.orgId = row.id;
  user.company = row.name;
  if (user.tier === "dedicated") {
    d1(`INSERT OR IGNORE INTO tenant (organizationId, tier, databaseBinding, createdAt) VALUES ('${row.id}', 'dedicated', '${user.binding}', date('now'))`);
  }
  console.log(`${user.company} (${user.orgId}): ${user.tier}`);
}
// Every company on staging, so nothing else survives the clean-up below.
const stagingOrgs = new Set([DEMO, ...d1("SELECT id FROM organization").map((r) => r.id)]);

// ---------- 2. remove every other company's rows from both staging databases ----------
async function onStaging(database, work) {
  const client = new pg.Client({ connectionString: onDatabase(stagingOwner, database).toString() });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

for (const { database } of ALL) {
  await onStaging(database, async (client) => {
    // The tables with an org_id, children before parents (a foreign key points from child to parent).
    const { rows: tables } = await client.query(`SELECT c.table_schema || '.' || c.table_name AS name FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.column_name = 'org_id' AND t.table_type = 'BASE TABLE' AND c.table_schema = 'public'`);
    const { rows: edges } = await client.query(`SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent FROM pg_constraint WHERE contype = 'f'`);
    const names = tables.map((t) => t.name.replace(/^public\./, ""));
    const ordered = [];
    const visit = (table, seen = new Set()) => {
      if (ordered.includes(table) || seen.has(table)) return;
      seen.add(table);
      for (const edge of edges) if (edge.parent.replace(/^public\./, "") === table && names.includes(edge.child.replace(/^public\./, ""))) visit(edge.child.replace(/^public\./, ""), seen);
      ordered.push(table);
    };
    for (const table of names) visit(table);
    await client.query("BEGIN");
    let removed = 0;
    for (const table of ordered) {
      // Table names come from the catalog, quoted as identifiers.
      const result = await client.query(`DELETE FROM public.${pg.escapeIdentifier(table)} WHERE NOT (org_id = ANY($1::text[]))`, [[...stagingOrgs]]);
      removed += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
    console.log(`${database}: removed ${removed} rows of companies that are not on staging.`);
  });
}

// ---------- 3. demo sales for each test company, and the enterprise marker ----------
for (const user of USERS) {
  const database = user.tier === "dedicated" ? DEDICATED[0].database : ALL[0].database;
  const seeded = spawnSync(process.execPath, [here("scripts/seed-my-company.mjs"), "--org", user.orgId], {
    encoding: "utf8",
    shell: false,
    env: { ...process.env, MIGRATION_DATABASE_URL: onDatabase(stagingOwner, database).toString(), NODE_NO_WARNINGS: "1" },
  });
  console.log(`${user.company}: ${(seeded.stdout || seeded.stderr).trim().split("\n").at(-1)}`);
  if (user.tier === "dedicated") {
    await onStaging(database, async (client) => {
      const result = await client.query("UPDATE customers SET name = 'ENT ' || name WHERE org_id = $1 AND name NOT LIKE 'ENT %'", [user.orgId]);
      console.log(`${user.company}: marked ${result.rowCount} customer names with "ENT ".`);
    });
  }
  // ---------- 4. the policies, for search_sales_policy ----------
  const embedded = spawnSync(
    process.execPath,
    [here("scripts/embed.mjs"), "--env", ".env.migrate.staging", "--worker-env", "staging", "--org", user.orgId, "--set", user.tier === "dedicated" ? "enterprise" : "standard"],
    { encoding: "utf8", shell: false, env: { ...process.env, MIGRATION_DATABASE_URL: stagingOwner, NODE_NO_WARNINGS: "1" }, cwd: here("") },
  );
  console.log(`${user.company}: ${(embedded.stdout || embedded.stderr).trim().split("\n").at(-1)}`);
}
console.log(`\nStaging test users are in .env.staging-users (git-ignored). Add them to GitHub as secrets for CI (ENVIRONMENTS.md).`);

// The environment for Wrangler: everything except .env.ai's CLOUDFLARE_ACCOUNT_ID (the Workers AI account).
function wranglerEnv() {
  const copy = { ...process.env };
  delete copy.CLOUDFLARE_ACCOUNT_ID;
  return copy;
}
