// The cross-tenant checks, run LIVE against the deployed staging Worker before every production release.
//
//   npm run staging:isolation
//
// test/tenancy/cross-tenant.test.ts proves isolation inside the Workers runtime against a throwaway database. This
// script proves it again on the real thing: staging's Worker, D1, KV, Hyperdrive config and Neon branch, reached the
// way Claude and ChatGPT reach them (OAuth sign-in, then /mcp).
//
// Staging has two test companies (scripts/staging-setup.mjs): A with the demo inventory, B with the other test
// company's, whose every name is unmistakable (test/fixtures.ts, OTHER_SECRETS). So any of B's words in A's answers,
// or any of A's SKUs in B's, is a leak. The script also writes as A and checks B cannot see it, and checks that a
// staging token opens nothing on production.
//
// The test users come from .env.staging-users locally, or from the CI secrets STAGING_SHARED_EMAIL,
// STAGING_SHARED_PASSWORD, STAGING_OTHER_EMAIL and STAGING_OTHER_PASSWORD. Exit code 1 on any failure.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEMO, OTHER, OTHER_SECRETS } from "../test/fixtures.ts";
import { mcp, PRODUCTION_URL, signInForToken } from "./staging-auth.mjs";

const usersFile = fileURLToPath(new URL("../.env.staging-users", import.meta.url));
const fileText = existsSync(usersFile) ? readFileSync(usersFile, "utf8") : "";
function setting(key) {
  const value = process.env[key] ?? new RegExp(`^${key}=(.*)$`, "m").exec(fileText)?.[1]?.trim();
  if (!value) throw new Error(`${key} is missing: run npm run staging:setup, or set the CI secret.`);
  return value;
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function call(token, name, args = {}) {
  const reply = await mcp(token, "tools/call", { name, arguments: args });
  if (reply.error || reply.httpStatus) return { failed: true, reply, all: JSON.stringify(reply) };
  const text = (reply.result?.content ?? []).map((c) => c.text ?? "").join("\n");
  return { failed: Boolean(reply.result?.isError), result: reply.result, text, all: `${text}\n${JSON.stringify(reply.result?.structuredContent ?? {})}` };
}

const A_SKUS = DEMO.products.map((p) => p.sku);
const leaksOfB = (answer) => OTHER_SECRETS.filter((secret) => answer.includes(secret));
const leaksOfA = (answer) => A_SKUS.filter((sku) => answer.includes(sku));

const A = { email: setting("STAGING_SHARED_EMAIL"), password: setting("STAGING_SHARED_PASSWORD") };
const B = { email: setting("STAGING_OTHER_EMAIL"), password: setting("STAGING_OTHER_PASSWORD") };
// inventory:admin as well, for the settings check: both test users own their companies, so the role allows it too.
for (const company of [A, B]) company.token = await signInForToken({ email: company.email, password: company.password, scope: "inventory:read inventory:write inventory:admin" });
check("both test users sign in through OAuth and get a token", Boolean(A.token && B.token));

// 1. Each company's own name, and only that.
const mineA = await call(A.token, "list_my_companies");
const mineB = await call(B.token, "list_my_companies");
check("A sees only its own company", !mineA.failed && /Staging Company A/.test(mineA.text) && !/Staging Company B/.test(mineA.text));
check("B sees only its own company", !mineB.failed && /Staging Company B/.test(mineB.text) && !/Staging Company A/.test(mineB.text));

// 2. Every read tool: A's answers hold none of B's words, and B's none of A's SKUs.
for (const [tool, args] of [
  ["show_stock", {}],
  ["list_suppliers", {}],
  ["list_stock_movements", {}],
  ["list_purchase_orders", {}],
  ["get_purchase_order", { po_no: "PO-0001" }],
  ["open_reorder_form", {}],
  ["show_inventory_dashboard", {}],
  ["get_company_settings", {}],
]) {
  const fromA = await call(A.token, tool, args);
  const fromB = await call(B.token, tool, args);
  check(`${tool}: A answers, with none of B's data`, !fromA.failed && leaksOfB(fromA.all).length === 0, leaksOfB(fromA.all).join(", "));
  check(`${tool}: B answers, with none of A's data`, !fromB.failed && leaksOfA(fromB.all).length === 0, leaksOfA(fromB.all).join(", "));
}

// 3. B's own name as an argument reaches nothing of B's.
const bySku = await call(A.token, "list_stock_movements", { sku: OTHER.sku });
check("A asking for B's SKU is told there is no such product", bySku.failed && leaksOfB(bySku.all).filter((s) => s !== OTHER.sku).length === 0);
const bySupplier = await call(A.token, "create_purchase_order", { supplier: OTHER.supplier, lines: [{ sku: OTHER.sku, quantity: 1 }] });
check("A cannot order from B's supplier", bySupplier.failed);

// 4. A write by A is invisible to B.
const sku = A_SKUS[0];
const before = await call(B.token, "list_purchase_orders");
const made = await call(A.token, "create_purchase_order", { supplier: DEMO.products[0].supplier, lines: [{ sku, quantity: 1 }], note: "staging isolation check" });
const number = made.result?.structuredContent?.purchase_order?.po_no;
check("A can create a purchase order", !made.failed && Boolean(number), number ?? made.text.slice(0, 120));
const after = await call(B.token, "list_purchase_orders");
check("B's purchase orders are unchanged after A's write", !after.failed && after.all === before.all && !after.all.includes("staging isolation check"));

// 5. Settings are per company: a change by A does not reach B.
const marker = 100000 + Math.floor(Math.random() * 800000);
const changed = await call(A.token, "update_company_settings", { po_approval_threshold: marker });
const settingsA = await call(A.token, "get_company_settings");
const settingsB = await call(B.token, "get_company_settings");
check("A's settings change is saved for A", !changed.failed && settingsA.all.includes(String(marker)), changed.failed ? changed.all.slice(0, 160) : "");
check("B's settings do not have A's change", !settingsB.failed && !settingsB.all.includes(String(marker)));

// 6. No tool takes a company: an org_id argument is refused, not obeyed.
const forged = await call(A.token, "show_stock", { org_id: "anything" });
check("a company ID passed as an argument is refused", forged.failed);

// 7. Environments: a staging token opens nothing on production.
const onProduction = await fetch(`${PRODUCTION_URL}/mcp`, {
  method: "POST",
  headers: { authorization: `Bearer ${A.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
});
check("a staging token is refused by production's /mcp", onProduction.status === 401, `HTTP ${onProduction.status}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} cross-tenant checks passed on staging.`);
process.exit(failed ? 1 : 0);
