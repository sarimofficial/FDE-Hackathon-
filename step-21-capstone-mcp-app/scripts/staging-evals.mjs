// The eval (scripts/evals.mjs), run against STAGING as the last check before a production release.
//
//   npm run evals:staging                 # the Claude API if ANTHROPIC_API_KEY is set, otherwise Workers AI
//   npm run evals:staging -- --provider workers-ai
//
// Signs staging test user A in (scripts/staging-auth.mjs) with inventory:read only, so the live part can read but never
// change anything, then runs scripts/evals.mjs against staging's /mcp with --gate: it exits 1 when a pass rate drops
// below evals/baseline.json, and CI then does not offer the production deploy.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { STAGING_URL, signInForToken } from "./staging-auth.mjs";

const here = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
const usersFile = here(".env.staging-users");
const fileText = existsSync(usersFile) ? readFileSync(usersFile, "utf8") : "";
const setting = (key) => process.env[key] ?? new RegExp(`^${key}=(.*)$`, "m").exec(fileText)?.[1]?.trim();

const email = setting("STAGING_SHARED_EMAIL");
const password = setting("STAGING_SHARED_PASSWORD");
if (!email || !password) {
  console.error("STAGING_SHARED_EMAIL and STAGING_SHARED_PASSWORD are missing: run npm run staging:setup, or set the CI secrets.");
  process.exit(1);
}

const args = process.argv.slice(2);
const provider = args.includes("--provider") ? args[args.indexOf("--provider") + 1] : process.env.ANTHROPIC_API_KEY ? "claude" : "workers-ai";
const rest = args.filter((a, i) => a !== "--provider" && args[i - 1] !== "--provider");

const token = await signInForToken({ email, password, scope: "inventory:read" });
console.log(`Signed in a staging test user (inventory:read only). Running the ${provider} eval against staging, with the gate.`);
const run = spawnSync(process.execPath, [here("scripts/evals.mjs"), "--provider", provider, "--gate", ...rest], {
  stdio: "inherit",
  env: { ...process.env, EVAL_MCP_URL: `${STAGING_URL}/mcp`, EVAL_MCP_ACCESS_TOKEN: token },
});
process.exit(run.status ?? 1);
