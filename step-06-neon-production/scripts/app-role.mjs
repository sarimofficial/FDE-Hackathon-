// Local runs: gives stockroom_app a new password on the DEVELOPMENT branch (the one
// in .env.migrate) and writes its connection string, without printing it, into
// .env.dev (git-ignored) as the local stand-in for the Hyperdrive binding:
//
//   npm run db:app-role
//
// `npm run dev` loads .env.dev, and Wrangler then points the HYPERDRIVE binding at
// that string (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE). The tests
// read it too. The live Worker never sees it: it reaches the production branch
// through Hyperdrive, set up by `npm run db:hyperdrive`.
//
// Each run sets a NEW password on that branch, so an older string stops working.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { APP_ROLE, ownerUrlFromEnv, pooled, resetAppRole } from "./app-role-lib.mjs";

const ENV_DEV = fileURLToPath(new URL("../.env.dev", import.meta.url));
const KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

const appUrl = await resetAppRole(ownerUrlFromEnv(".env.migrate"));

// Locally there is no Hyperdrive in front of Neon, so use Neon's own pooler.
// Setting the company per transaction (set_config(..., true)) works through it too.
let lines = [];
try {
  lines = (await readFile(ENV_DEV, "utf8")).split(/\r?\n/).filter((line) => line !== "" && !line.startsWith(`${KEY}=`));
} catch {
  lines = ["# Written by npm run db:app-role. Git-ignored: it holds a password."];
}
lines.push(`${KEY}=${pooled(appUrl).toString()}`);
await writeFile(ENV_DEV, `${lines.join("\n")}\n`);
console.log(`${APP_ROLE} is ready on the development branch, and its address is in .env.dev (not shown).`);
