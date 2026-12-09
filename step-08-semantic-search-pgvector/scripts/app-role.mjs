// Local runs: gives every Worker role a new password on the DEVELOPMENT branch (the
// one in .env.migrate) and writes each connection string, without printing it, into
// .env.dev (git-ignored) as the local stand-in for its Hyperdrive binding:
//
//   npm run db:app-role
//
// stockroom_app             -> neondb               -> CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
// stockroom_enterprise_app  -> stockroom_enterprise -> CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE
//
// `npm run dev` loads .env.dev, and Wrangler points each binding at its string. The
// tests read them too. The live Worker never sees them: it reaches the production
// branch through Hyperdrive, set up by `npm run db:hyperdrive`.
//
// Each run sets NEW passwords on that branch, so older strings stop working.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ownerUrlFromEnv, pooled, resetAppRole } from "./app-role-lib.mjs";
import { ALL, onDatabase } from "./tenant-databases.mjs";

const ENV_DEV = fileURLToPath(new URL("../.env.dev", import.meta.url));
const keyFor = (binding) => `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;

const ownerUrl = ownerUrlFromEnv(".env.migrate");
let lines = [];
try {
  lines = (await readFile(ENV_DEV, "utf8")).split(/\r?\n/).filter((line) => line !== "");
} catch {
  lines = ["# Written by npm run db:app-role. Git-ignored: it holds passwords."];
}

for (const tenant of ALL) {
  const appUrl = await resetAppRole(ownerUrl, tenant.role);
  // Locally there is no Hyperdrive in front of Neon, so use Neon's own pooler.
  // Setting the company per transaction (set_config(..., true)) works through it too.
  const local = pooled(onDatabase(appUrl, tenant.database));
  const key = keyFor(tenant.binding);
  lines = lines.filter((line) => !line.startsWith(`${key}=`));
  lines.push(`${key}=${local.toString()}`);
  console.log(`${tenant.role} is ready on the development branch for ${tenant.database}; its address is in .env.dev (not shown).`);
}
await writeFile(ENV_DEV, `${lines.join("\n")}\n`);
