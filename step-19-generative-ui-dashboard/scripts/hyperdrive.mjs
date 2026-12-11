// One Hyperdrive config per tenant database on a deployed environment's Neon branch, each logged in as that
// database's own role with a new password (scripts/tenant-databases.mjs). Step 18: staging and production each
// have their own branch, owner file and configs, so a staging config can never reach production's data:
//
//   npm run db:hyperdrive:staging   a staging branch (.env.migrate.staging), env.staging (step 19: not provisioned)
//   npm run db:hyperdrive           branch production of the "FDE Hackathon" Neon project (.env.migrate.deploy), env.production
//
// learn-mcp-step-19[-staging]-sales       -> neondb               as stockroom_app             (binding HYPERDRIVE)
// learn-mcp-step-19[-staging]-enterprise  -> stockroom_enterprise as stockroom_enterprise_app  (binding HYPERDRIVE_ENTERPRISE)
//
// A config whose binding still has the placeholder ID in that environment's section of wrangler.jsonc is
// created, and its ID printed for wrangler.jsonc; one with a real ID is updated with a fresh password.
// The roles' passwords are per branch: resetting them on staging does not touch production. Hyperdrive keeps the passwords; the Worker only ever sees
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
const ENVIRONMENTS = {
  staging: { envFile: ".env.migrate.staging", suffix: "-staging" },
  production: { envFile: ".env.migrate.deploy", suffix: "" },
};
const envName = process.argv[process.argv.indexOf("--env") + 1];
const environment = process.argv.includes("--env") ? ENVIRONMENTS[envName] : undefined;
if (!environment) {
  console.error("Say which environment: --env staging or --env production.");
  process.exit(1);
}
// wrangler.jsonc has whole-line // comments only, so dropping them leaves JSON.
const wranglerJson = JSON.parse(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n"),
);
const hyperdriveList = wranglerJson.env[envName].hyperdrive;
// Read the owner's address from THIS environment's file, whatever else is loaded, so a staging config can never
// be pointed at production's branch by running the script with the wrong --env-file.
const fromFile = /^MIGRATION_DATABASE_URL=(.*)$/m.exec(readFileSync(new URL(`../${environment.envFile}`, import.meta.url), "utf8"))?.[1];
process.env.MIGRATION_DATABASE_URL = fromFile?.trim().replace(/^"|"$/g, "") ?? "";
const ownerUrl = ownerUrlFromEnv(environment.envFile);
// learn-mcp-step-19-sales becomes learn-mcp-step-19-staging-sales on staging.
const configName = (name) => name.replace("learn-mcp-step-19", `learn-mcp-step-19${environment.suffix}`);

let failed = false;
for (const tenant of ALL) {
  const existingId = hyperdriveList.find((entry) => entry.binding === tenant.binding)?.id;
  if (existingId === undefined) {
    console.error(`${tenant.binding} is not in env.${envName}.hyperdrive in wrangler.jsonc. Add it (with the placeholder ID) first.`);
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
    : ["hyperdrive", "create", configName(tenant.config), `--connection-string=${appUrl}`, "--caching-disabled", "--sslmode=require"];
  const result = spawnSync(process.execPath, [wrangler, ...args], { encoding: "utf8", shell: false });
  const hide = (text) => (text ?? "").replaceAll(password, "********").replaceAll(encodeURIComponent(password), "********");
  process.stdout.write(hide(result.stdout));
  process.stderr.write(hide(result.stderr));
  if (result.status !== 0) {
    console.error(`${configName(tenant.config)}: ${updating ? "update" : "create"} failed. ${tenant.role}'s new password is already set; run this again.`);
    failed = true;
    continue;
  }
  if (!updating) {
    const id = /[0-9a-f]{32}|[0-9a-f-]{36}/.exec(result.stdout ?? "")?.[0];
    console.log(`\n${configName(tenant.config)}: put this ID in env.${envName} of wrangler.jsonc for ${tenant.binding} (it is not a secret): ${id ?? "see above"}`);
  } else {
    console.log(`\n${configName(tenant.config)} (${existingId}) now uses ${tenant.role}'s new password.`);
  }
}
if (failed) process.exit(1);
