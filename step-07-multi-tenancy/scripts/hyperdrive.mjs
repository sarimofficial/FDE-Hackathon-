// Production: one Hyperdrive config per tenant database on the PRODUCTION branch
// (the one in .env.migrate.deploy), each logged in as that database's own role with
// a new password (scripts/tenant-databases.mjs):
//
//   npm run db:hyperdrive
//
// learn-mcp-step-07-sales       -> neondb               as stockroom_app             (binding HYPERDRIVE)
// learn-mcp-step-07-enterprise  -> stockroom_enterprise as stockroom_enterprise_app  (binding HYPERDRIVE_ENTERPRISE)
//
// A config whose binding still has the placeholder ID in wrangler.jsonc is created,
// and its ID printed for wrangler.jsonc; one with a real ID is updated with a fresh
// password. Hyperdrive keeps the passwords; the Worker only ever sees
// env.<BINDING>.connectionString.
//
// - Query caching is OFF on every config. Hyperdrive would cache a read by its SQL
//   text and parameters, which do not include the company set by set_config. Company
//   B could then get company A's cached answer to the same query (book lesson 19.9).
// - Neon's DIRECT address (no "-pooler"): Hyperdrive is the pool.
// - Wrangler is run with node and no shell, so the string travels as one argument and
//   is never echoed; anything Wrangler prints has the password blanked out.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ownerUrlFromEnv, resetAppRole } from "./app-role-lib.mjs";
import { ALL, onDatabase } from "./tenant-databases.mjs";

const PLACEHOLDER = "set-by-npm-run-db-hyperdrive";
// Its bin file by path: the package does not export it by name.
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const ownerUrl = ownerUrlFromEnv(".env.migrate.deploy");

let failed = false;
for (const tenant of ALL) {
  const existingId = new RegExp(`"binding":\\s*"${tenant.binding}",\\s*"id":\\s*"([^"]+)"`).exec(config)?.[1];
  if (existingId === undefined) {
    console.error(`${tenant.binding} is not in wrangler.jsonc's "hyperdrive" list. Add it (with the placeholder ID) first.`);
    failed = true;
    continue;
  }
  const updating = existingId !== PLACEHOLDER;

  const appUrl = onDatabase(await resetAppRole(ownerUrl, tenant.role), tenant.database);
  const password = appUrl.password;
  // Hyperdrive takes TLS as its own option, not as URL parameters. "require" encrypts;
  // "verify-full" would need a CA certificate uploaded to Cloudflare first.
  appUrl.search = "";

  const args = updating
    ? ["hyperdrive", "update", existingId, `--connection-string=${appUrl}`, "--caching-disabled", "--sslmode=require"]
    : ["hyperdrive", "create", tenant.config, `--connection-string=${appUrl}`, "--caching-disabled", "--sslmode=require"];
  const result = spawnSync(process.execPath, [wrangler, ...args], { encoding: "utf8", shell: false });
  const hide = (text) => (text ?? "").replaceAll(password, "********").replaceAll(encodeURIComponent(password), "********");
  process.stdout.write(hide(result.stdout));
  process.stderr.write(hide(result.stderr));
  if (result.status !== 0) {
    console.error(`${tenant.config}: ${updating ? "update" : "create"} failed. ${tenant.role}'s new password is already set; run this again.`);
    failed = true;
    continue;
  }
  if (!updating) {
    const id = /[0-9a-f]{32}|[0-9a-f-]{36}/.exec(result.stdout ?? "")?.[0];
    console.log(`\n${tenant.config}: put this ID in wrangler.jsonc for ${tenant.binding} (it is not a secret): ${id ?? "see above"}`);
  } else {
    console.log(`\n${tenant.config} (${existingId}) now uses ${tenant.role}'s new password.`);
  }
}
if (failed) process.exit(1);
