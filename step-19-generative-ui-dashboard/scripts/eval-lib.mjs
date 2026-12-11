// Step 17: small helpers shared by the eval scripts (eval-token.mjs and evals.mjs).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const STEP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = join(STEP_DIR, ".dev.vars");

/** The deployed server's /mcp URL, from BETTER_AUTH_URL in wrangler.jsonc, so the scripts follow the step's own Worker. */
export function mcpUrlFromWrangler() {
  if (process.env.EVAL_MCP_URL) return process.env.EVAL_MCP_URL;
  const config = readFileSync(join(STEP_DIR, "wrangler.jsonc"), "utf8");
  const match = config.match(/"BETTER_AUTH_URL"\s*:\s*"(https:\/\/[^"]+)"/);
  if (!match) throw new Error("No https BETTER_AUTH_URL in wrangler.jsonc. Set EVAL_MCP_URL to the deployed /mcp URL.");
  return `${match[1].replace(/\/$/, "")}/mcp`;
}

/** Set KEY=value in .dev.vars (git-ignored), replacing the line if it is there. The value is never printed. */
export function setDevVar(key, value) {
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(value)) throw new Error(`${key} has characters that do not belong in .dev.vars.`);
  const lines = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8").split(/\r?\n/) : [];
  const at = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (at >= 0) lines[at] = `${key}=${value}`;
  else {
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(`${key}=${value}`, "");
  }
  writeFileSync(DEV_VARS, lines.join("\n"));
}

/** Read KEY from .dev.vars (or the environment), or undefined when it is missing or empty. */
export function devVar(key) {
  if (process.env[key]) return process.env[key];
  if (!existsSync(DEV_VARS)) return undefined;
  const line = readFileSync(DEV_VARS, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  const value = line?.slice(key.length + 1).trim().replace(/^"(.*)"$/, "$1");
  return value || undefined;
}
