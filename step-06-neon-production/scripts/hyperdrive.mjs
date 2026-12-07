// Production: points Hyperdrive at the PRODUCTION branch (the one in
// .env.migrate.deploy), logged in as stockroom_app with a new password:
//
//   npm run db:hyperdrive
//
// The first run creates the config "learn-mcp-step-06-sales" and prints its ID for
// wrangler.jsonc; later runs update it with a fresh password. Hyperdrive keeps the
// password; the Worker only ever sees env.HYPERDRIVE.connectionString.
//
// - Query caching is OFF. Hyperdrive would cache a read by its SQL text and
//   parameters, which do not include the company set by set_config. Company B
//   could then get company A's cached answer to the same query (book lesson 19.9).
// - Neon's DIRECT address (no "-pooler"): Hyperdrive is the pool.
// - Wrangler is run with node and no shell, so the string travels as one argument and
//   is never echoed; anything Wrangler prints has the password blanked out.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { APP_ROLE, ownerUrlFromEnv, resetAppRole } from "./app-role-lib.mjs";

const NAME = "learn-mcp-step-06-sales";
const PLACEHOLDER = "set-by-npm-run-db-hyperdrive";
// Its bin file by path: the package does not export it by name.
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const existingId = /"binding":\s*"HYPERDRIVE",\s*"id":\s*"([^"]+)"/.exec(config)?.[1];
const updating = existingId !== undefined && existingId !== PLACEHOLDER;

const appUrl = await resetAppRole(ownerUrlFromEnv(".env.migrate.deploy"));
const password = appUrl.password;
// Hyperdrive takes TLS as its own option, not as URL parameters. "require" encrypts;
// "verify-full" would need a CA certificate uploaded to Cloudflare first.
appUrl.search = "";

const args = updating
  ? ["hyperdrive", "update", existingId, `--connection-string=${appUrl}`, "--caching-disabled", "--sslmode=require"]
  : ["hyperdrive", "create", NAME, `--connection-string=${appUrl}`, "--caching-disabled", "--sslmode=require"];
const result = spawnSync(process.execPath, [wrangler, ...args], { encoding: "utf8", shell: false });
const hide = (text) => (text ?? "").replaceAll(password, "********").replaceAll(encodeURIComponent(password), "********");
process.stdout.write(hide(result.stdout));
process.stderr.write(hide(result.stderr));
if (result.status !== 0) {
  console.error(`Hyperdrive ${updating ? "update" : "create"} failed. ${APP_ROLE}'s new password is already set on the branch; run this again.`);
  process.exit(result.status ?? 1);
}
if (!updating) {
  const id = /[0-9a-f]{32}|[0-9a-f-]{36}/.exec(result.stdout ?? "")?.[0];
  console.log(`\nPut this ID in wrangler.jsonc under "hyperdrive" (it is not a secret): ${id ?? "see the output above"}`);
} else {
  console.log(`\nHyperdrive ${existingId} now uses ${APP_ROLE}'s new password.`);
}
