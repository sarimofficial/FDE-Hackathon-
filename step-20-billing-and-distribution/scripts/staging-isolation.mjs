// Step 18: the cross-tenant checks, run LIVE against the deployed staging Worker before every production release.
//
//   npm run staging:isolation
//
// test/tenancy/cross-tenant.test.ts proves isolation inside the Workers runtime against a throwaway database.
// This script proves it again on the real thing: staging's Worker, D1, KV, Hyperdrive configs and Neon branch,
// reached the way Claude and ChatGPT reach them (OAuth sign-in, then /mcp). CI runs it after each staging deploy,
// and the production deploy waits for it (.github/workflows/step-18-ci.yml).
//
// Staging has two test companies (scripts/staging-setup.mjs): A on the shared tier, B on the dedicated tier, with
// the same demo sales except that every customer of B is named "ENT ...". So any "ENT " name in A's answers, or
// any name without it in B's, is a leak. The script also writes as A and checks B cannot see it, and checks that
// a staging token opens nothing on production.
//
// The test users come from .env.staging-users locally, or from the CI secrets STAGING_SHARED_EMAIL,
// STAGING_SHARED_PASSWORD, STAGING_ENTERPRISE_EMAIL and STAGING_ENTERPRISE_PASSWORD. Exit code 1 on any failure.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mcp, signInForToken } from "./staging-auth.mjs";

const PRODUCTION_MCP = "https://learn-mcp-step-20.alikhan41744.workers.dev/mcp";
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

// Every customer name anywhere in a tool's structured result (not emails).
function customerNames(value, out = []) {
  if (Array.isArray(value)) value.forEach((item) => customerNames(item, out));
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if (/customer/i.test(key) && typeof inner === "string" && !inner.includes("@")) out.push(inner);
      else customerNames(inner, out);
    }
  }
  return out;
}

async function call(token, name, args = {}) {
  const reply = await mcp(token, "tools/call", { name, arguments: args });
  if (reply.error || reply.httpStatus) return { failed: true, reply };
  return { failed: Boolean(reply.result?.isError), result: reply.result, text: (reply.result?.content ?? []).map((c) => c.text ?? "").join("\n") };
}

const A = { label: "A (shared tier)", email: setting("STAGING_SHARED_EMAIL"), password: setting("STAGING_SHARED_PASSWORD") };
const B = { label: "B (dedicated tier)", email: setting("STAGING_ENTERPRISE_EMAIL"), password: setting("STAGING_ENTERPRISE_PASSWORD") };
// sales:admin as well, for the settings check: both test users own their companies, so the role allows it too.
for (const company of [A, B]) company.token = await signInForToken({ email: company.email, password: company.password, scope: "sales:read sales:write sales:admin" });
check("both test users sign in through OAuth and get a token", Boolean(A.token && B.token));

// 1. Each company's own name, and only that.
const mineA = await call(A.token, "list_my_companies");
const mineB = await call(B.token, "list_my_companies");
check("A sees only its own company", !mineA.failed && /Staging Shared/.test(mineA.text) && !/Staging Enterprise/.test(mineA.text));
check("B sees only its own company", !mineB.failed && /Staging Enterprise/.test(mineB.text) && !/Staging Shared/.test(mineB.text));

// 2. Orders and sales: no "ENT " customer for A, nothing else for B.
for (const [tool, args] of [
  ["list_orders", { limit: 50 }],
  ["get_sales_summary", { group_by: "customer", limit: 20 }],
]) {
  const fromA = await call(A.token, tool, args);
  const fromB = await call(B.token, tool, args);
  const namesA = customerNames(fromA.result?.structuredContent);
  const namesB = customerNames(fromB.result?.structuredContent);
  check(`${tool}: A gets rows, none of them B's`, !fromA.failed && namesA.length > 0 && namesA.every((n) => !n.startsWith("ENT ")), `${namesA.length} customer names`);
  check(`${tool}: B gets rows, all of them its own`, !fromB.failed && namesB.length > 0 && namesB.every((n) => n.startsWith("ENT ")), `${namesB.length} customer names`);
}

// 3. A write by A is invisible to B.
// open_order_form lists the caller's own customers and products: the same lists the order form widget uses.
const formA = await call(A.token, "open_order_form");
const email = formA.result?.structuredContent?.customers?.[0]?.email;
const product = formA.result?.structuredContent?.products?.[0]?.name;
const formB = await call(B.token, "open_order_form");
const customersB = formB.result?.structuredContent?.customers ?? [];
check("open_order_form: B's customer list holds only its own customers", !formB.failed && customersB.length > 0 && customersB.every((c) => c.name.startsWith("ENT ")), `${customersB.length} customers`);
if (email && product) {
  const created = await call(A.token, "create_order", { customer_email: email, items: [{ product, quantity: 1 }] });
  const number = /SO-\d+/.exec(created.text)?.[0];
  check("A can record an order", !created.failed && Boolean(number), number ?? created.text.slice(0, 120));
  const seenByB = await call(B.token, "list_orders", { limit: 50 });
  const leaked = customerNames(seenByB.result?.structuredContent).some((n) => !n.startsWith("ENT ")) || (number !== undefined && seenByB.text.includes(number + '"'));
  check("B's orders still hold only its own customers after A's write", !seenByB.failed && !leaked);
} else {
  check("found a customer and product of A's to order with", false, "list_orders gave no email or product");
}

// 4. Settings are per company: a change by A does not reach B.
const marker = 100000 + Math.floor(Math.random() * 800000);
const changed = await call(A.token, "update_company_settings", { large_order_threshold: marker });
const settingsA = await call(A.token, "get_company_settings");
const settingsB = await call(B.token, "get_company_settings");
check("A's settings change is saved for A", !changed.failed && JSON.stringify(settingsA.result ?? {}).includes(String(marker)), changed.failed ? JSON.stringify(changed.reply ?? changed.text).slice(0, 160) : "");
check("B's settings do not have A's change", !settingsB.failed && !JSON.stringify(settingsB.result ?? {}).includes(String(marker)));

// 5. No tool takes a company: an org_id argument is refused, not obeyed.
const forged = await call(A.token, "list_orders", { limit: 5, org_id: "anything" });
check("a company ID passed as an argument is refused", forged.failed);

// 6. Environments: a staging token opens nothing on production.
const onProduction = await fetch(PRODUCTION_MCP, {
  method: "POST",
  headers: { authorization: `Bearer ${A.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
});
check("a staging token is refused by production's /mcp", onProduction.status === 401, `HTTP ${onProduction.status}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} cross-tenant checks passed on staging.`);
process.exit(failed ? 1 : 0);
