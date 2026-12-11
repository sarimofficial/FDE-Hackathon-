// Gives staging its OWN two test companies, and nothing of production's:
//
//   npm run staging:setup
//
// Staging has its own Neon branch (made empty from the project's main branch, with the migrations applied), its own
// D1, KV and Hyperdrive config (ENVIRONMENTS.md). This script:
//   1. creates two test users on the staging Worker (sign-up through its own API, as the sign-in page does), with
//      generated passwords kept in the git-ignored .env.staging-users (and, for CI, in GitHub secrets). Each sign-up
//      makes the user's own company (src/auth.ts);
//   2. writes an inventory into each company: A gets the demo company's (test/fixtures.ts), B gets the other test
//      company's, whose every name is unmistakable, so a leak between the two is easy to see
//      (scripts/staging-isolation.mjs).
// Safe to run again: a user who exists is kept, and a company that already has products is left alone.
//
// It refuses to run unless .env.migrate.staging points at a different Neon host from .env.migrate.deploy.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { DEMO, OTHER_SEED } from "../test/fixtures.ts";
import { seedCompany } from "../test/seed.ts";
import { requireStaging, STAGING_URL } from "./staging-auth.mjs";

const here = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const wrangler = here("node_modules/wrangler/bin/wrangler.js");
const USERS_FILE = here(".env.staging-users");

function envValue(file, key) {
  if (!existsSync(file)) return undefined;
  return new RegExp(`^${key}=(.*)$`, "m").exec(readFileSync(file, "utf8"))?.[1]?.trim().replace(/^"|"$/g, "");
}

// ---------- 0. staging only, and not production's database ----------
requireStaging(STAGING_URL);
const stagingOwner = envValue(here(".env.migrate.staging"), "MIGRATION_DATABASE_URL");
const productionOwner = envValue(here(".env.migrate.deploy"), "MIGRATION_DATABASE_URL");
if (!stagingOwner || !URL.canParse(stagingOwner)) throw new Error("No MIGRATION_DATABASE_URL in .env.migrate.staging.");
if (productionOwner && URL.canParse(productionOwner) && new URL(productionOwner).hostname === new URL(stagingOwner).hostname) {
  throw new Error(".env.migrate.staging points at production's Neon branch. Refusing.");
}

// ---------- 1. test users and their companies ----------
// A's inventory is the demo's without the planted injection note (that one is for the tests only).
const demoForStaging = { ...DEMO, suppliers: DEMO.suppliers.map(({ notes, ...supplier }) => supplier) };
const USERS = [
  { key: "STAGING_SHARED", name: "Staging Company A", seed: demoForStaging },
  { key: "STAGING_OTHER", name: "Staging Company B", seed: OTHER_SEED },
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
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", "learn-mcp-step-21-staging-auth", "--remote", "--env", "staging", "--json", "--command", sql], {
    encoding: "utf8",
    shell: false,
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
  console.log(`${user.company}: ${user.orgId}`);
}

// ---------- 2. an inventory for each test company ----------
const client = new pg.Client({ connectionString: stagingOwner });
client.on("error", () => undefined);
await client.connect();
try {
  for (const user of USERS) {
    // Row-level security is forced, so even the owner must set the company to see its rows.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [user.orgId]);
    const { rows } = await client.query("SELECT count(*)::int AS n FROM public.products WHERE org_id = $1", [user.orgId]);
    await client.query("COMMIT");
    if (rows[0].n > 0) {
      console.log(`${user.company} already has ${rows[0].n} products.`);
      continue;
    }
    await seedCompany((sql, params) => client.query(sql, params), user.orgId, user.seed);
    console.log(`${user.company}: ${user.seed.products.length} products, ${user.seed.purchase_orders?.length ?? 0} purchase orders.`);
  }
} finally {
  await client.end();
}
console.log(`\nStaging test users are in .env.staging-users (git-ignored). Add them to GitHub as secrets for CI (ENVIRONMENTS.md).`);
