// Step 07, prompt 7: the cross-tenant suite.
//
// Two companies, each reached the way production reaches it: claims from a token ->
// resolveTenant (membership and role from D1, tier from the registry) -> the tenant
// router -> the tools. Only the token's signature check is skipped (that is Better
// Auth's, tested by the 401 tests in test/server.test.ts).
//   A = "demo", SHARED tier: the shared database, as stockroom_app.
//   B = "test-enterprise-company", DEDICATED tier: its own database, as
//       stockroom_enterprise_app.
// Each side tries to reach the other through every tool, resource and prompt, with
// guessed IDs, names, cursors, URIs, KV keys and extra arguments; with a query that
// has no WHERE clause; by claiming a company it does not belong to; and after
// removal. Every attempt must fail, and nothing of the other company may appear.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { ORG_CLAIM } from "../../src/auth-options";
import { encodeCursor } from "../../src/orders";
import { COMPARISONS, QUESTIONS } from "../../src/sales";
import { createServer } from "../../src/server";
import { resolveTenant, type TenantContext } from "../../src/tenancy/context";
import { tenantKey } from "../../src/tenancy/names";
import { salesDatabaseFor } from "../../src/tenancy/router";
import { forTenant } from "../../src/tenant";
import { WIDGETS } from "../../src/widgets";
import { confirmedCall, testServices } from "../context";

const SHARED_URL = inject("testDatabaseUrl");
const ENTERPRISE_URL = inject("testEnterpriseUrl");
const SHARED_OWNER_URL = inject("testOwnerUrl");
const ENTERPRISE_OWNER_URL = inject("testEnterpriseOwnerUrl");

const A = "demo";
const B = "test-enterprise-company";
// What the Worker's two Hyperdrive bindings point at, in this test run.
const BINDINGS = {
  HYPERDRIVE: { connectionString: SHARED_URL },
  HYPERDRIVE_ENTERPRISE: { connectionString: ENTERPRISE_URL },
};
// Every way a tool call might try to name another company. No tool has such a field. Until step 15 they were
// ignored; from step 16 every input schema is strict, so a call that carries one is refused before it runs.
const forged = (org: string) => ({ org_id: org, orgId: org, organizationId: org, company: org, tenant_id: org, user_id: "x" });
const FORGED_KEYS = new Set(Object.keys(forged("")));
const withoutForged = (args: Record<string, unknown>) => Object.fromEntries(Object.entries(args).filter(([key]) => !FORGED_KEYS.has(key)));

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

// ---------- People, companies and the registry in the test D1 ----------

interface Person {
  userId: string;
  email: string;
}

async function person(label: string): Promise<Person> {
  const userId = crypto.randomUUID();
  const email = `${label}-${userId.slice(0, 8)}@cross-tenant.example`;
  const now = new Date().toISOString();
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, label, email, now, now)
    .run();
  return { userId, email };
}

async function join(who: Person, orgId: string, role: string): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, who.userId, role, new Date().toISOString())
    .run();
}

// ---------- Connecting the way src/index.ts does ----------

type Called = { refused: boolean; text: string };
type Connected =
  | { ok: true; context: TenantContext; tool: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>; call: (name: string, args: Record<string, unknown>) => Promise<Called>; rpc: (method: string, params: unknown) => Promise<string> }
  | { ok: false; message: string };

async function connect(who: Person, orgClaim: string): Promise<Connected> {
  const resolved = await resolveTenant(env.DB, { sub: who.userId, [ORG_CLAIM]: orgClaim }, ORG_CLAIM);
  if (!resolved.ok) return resolved;
  const route = salesDatabaseFor(BINDINGS, resolved.context);
  if (!route.ok) return route;
  const context = resolved.context;
  const handler = createMcpHandler(() => createServer(env.DB, route.connectionString, context, testServices()), { route: "/mcp" });
  async function rpc(method: string, params: unknown): Promise<string> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    const body = await response.text();
    return body.startsWith("{") ? body : (body.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? body);
  }
  async function tool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return (JSON.parse(await rpc("tools/call", { name, arguments: args })) as { result: ToolResult }).result;
  }
  // Step 16: a call that may be refused either as a tool error or as a JSON-RPC error (invalid params).
  async function call(name: string, args: Record<string, unknown>): Promise<Called> {
    const body = await rpc("tools/call", { name, arguments: args });
    const reply = JSON.parse(body) as { result?: ToolResult; error?: unknown };
    return { refused: Boolean(reply.error) || Boolean(reply.result?.isError), text: body };
  }
  return { ok: true, context, tool, call, rpc };
}

async function connected(who: Person, orgClaim: string) {
  const result = await connect(who, orgClaim);
  if (!result.ok) throw new Error(`expected to connect, got: ${result.message}`);
  return result;
}

async function ownerRows<T>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as T[];
  } finally {
    await client.end();
  }
}

// ---------- The two companies ----------

let aAdmin: Person, aMember: Person, bAdmin: Person, bMember: Person, both: Person;
// Text that exists only in one company. If it shows up in the other's answers, that is a leak.
let A_MARKERS: string[];
let B_MARKERS: string[];
let entOrderId: number;
// One sales report of each company (step 13), started through the tool, so each side has a real
// report ID of the other's to aim at.
let A_REPORT_ID: string;
let B_REPORT_ID: string;

beforeAll(async () => {
  const now = new Date().toISOString();
  for (const [id, name] of [[A, "Alpha Demo Traders"], [B, "Bravo Enterprise Holdings"]]) {
    await env.DB.prepare('INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(id, name, `cross-${id}`, now)
      .run();
  }
  // The registry: B is dedicated, A has no row (shared).
  await env.DB.prepare('INSERT OR REPLACE INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(B, "dedicated", "HYPERDRIVE_ENTERPRISE", now)
    .run();
  aAdmin = await person("alpha-admin");
  aMember = await person("alpha-member");
  bAdmin = await person("bravo-admin");
  bMember = await person("bravo-member");
  both = await person("in-both");
  await join(aAdmin, A, "admin");
  await join(aMember, A, "member");
  await join(bAdmin, B, "owner");
  await join(bMember, B, "member");
  await join(both, A, "member");
  await join(both, B, "member");

  // Each company's own, unmistakable settings, saved through the tools.
  expect((await (await connected(aAdmin, A)).tool("update_company_settings", { currency: "SEK", large_order_threshold: 313131 })).isError).toBeFalsy();
  expect((await (await connected(bAdmin, B)).tool("update_company_settings", { currency: "CHF", large_order_threshold: 424242 })).isError).toBeFalsy();
  // And each company's own, unmistakable playbook (step 10), saved through the admin tool.
  expect((await (await connected(aAdmin, A)).tool("update_company_playbook", PLAYBOOK_A)).isError).toBeFalsy();
  expect((await (await connected(bAdmin, B)).tool("update_company_playbook", PLAYBOOK_B)).isError).toBeFalsy();
  // Each company's own sales report, started through the tool (the Workflow is a recording stand-in here).
  const aReport = await (await connected(aAdmin, A)).tool("start_sales_report", { year: 2026 });
  const bReport = await (await connected(bAdmin, B)).tool("start_sales_report", { year: 2026 });
  expect(aReport.isError, aReport.content[0]?.text).toBeFalsy();
  expect(bReport.isError, bReport.content[0]?.text).toBeFalsy();
  A_REPORT_ID = aReport.structuredContent!.report_id as string;
  B_REPORT_ID = bReport.structuredContent!.report_id as string;

  // One real customer of A's, which the migrations also put in B's database (as
  // demo rows, hidden from B by row-level security).
  const [demoCustomer] = await ownerRows<{ name: string; email: string }>(SHARED_OWNER_URL, "SELECT name, email FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [A]);
  const entOrders = await ownerRows<{ order_id: number }>(ENTERPRISE_OWNER_URL, "SELECT order_id FROM orders WHERE org_id = $1 AND order_no = 'ENT-1'", [B]);
  entOrderId = entOrders[0]!.order_id;

  A_MARKERS = [demoCustomer!.name, demoCustomer!.email, aAdmin.email, aMember.email, "Alpha Demo Traders", "SEK", "313131", "at most 10% off", "sales manager", ...PLAYBOOK_A_WORDS];
  B_MARKERS = ["ENT-1", "Enterprise Secret Customer", "buyer@enterprise.example", "Enterprise Product", "Enterprise Category", "Sialkot", bAdmin.email, bMember.email, "Bravo Enterprise Holdings", "CHF", "424242", "at most 5% off", "regional director", "hotel kitchens", ...PLAYBOOK_B_WORDS];
});

// Step 16: bulk_import_orders (like remove_member) first asks the admin to type a word, so nothing is queued.
// Step 20: upgrade_plan is refused too: these tests put every company on the Team plan (testBilling), so there is
// nothing to upgrade to. The sweep still checks it takes no forged company and shows nothing of the other one.
const EXPECTED_REFUSALS = new Set(["create_order", "remove_member", "upgrade_plan"]);
// Step 16: these tools ask for a typed confirmation first, so the sweep confirms them and they really run.
// (Before this, bulk_import_orders stopped at the confirmation, no import ever started, and get_import_status
// failed with "no imports yet" on a fresh database: the probe proved nothing.)
const CONFIRMED_PROBES = new Set(["bulk_import_orders"]);
// Step 13: a report ID of the OTHER company is refused as "no such report", by both tools that take one.
const REPORT_ID_TOOLS = new Set(["get_report_status", "approve_report"]);
const isRefusedProbe = (name: string, args: Record<string, unknown>) => EXPECTED_REFUSALS.has(name) || (REPORT_ID_TOOLS.has(name) && "report_id" in args);

// Each company's playbook: words that exist only in that company. The probes below also
// save these same values again through update_company_playbook, so the playbooks stay put.
const PLAYBOOK_A = {
  monthly_sales_target: 1_717_171,
  product_terms: "Alpha playbook terms: payment within 15 days, no returns on opened bags.",
  sign_off_steps: ["Alpha playbook step: the sales manager signs off every discount.", "Alpha playbook step: Hina in finance approves refunds."],
};
const PLAYBOOK_B = {
  monthly_sales_target: 9_393_939,
  product_terms: "Bravo playbook terms: payment within 90 days, hotel kitchens only.",
  sign_off_steps: ["Bravo playbook step: the regional director signs off every order.", "Bravo playbook step: Omar in legal approves contracts."],
};
const PLAYBOOK_A_WORDS = ["1717171", "Alpha playbook", "Hina in finance"];
const PLAYBOOK_B_WORDS = ["9393939", "Bravo playbook", "Omar in legal"];

// Every tool, with arguments aimed at the other company. Admin tools are included:
// the caller is an admin of their own company, the strongest position to attack from.
function probes(other: "A" | "B"): [string, Record<string, unknown>][] {
  const target = other === "B"
    ? { org: B, customer: "Enterprise Secret Customer", email: "buyer@enterprise.example", product: "Enterprise Product", person: bMember.email, report: B_REPORT_ID }
    : { org: A, customer: A_MARKERS[0]!, email: A_MARKERS[1]!, product: "Basmati Rice 5kg", person: aMember.email, report: A_REPORT_ID };
  const f = forged(target.org);
  return [
    ["describe_schema", f],
    ...Object.keys(QUESTIONS).map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20, ...f }]),
    ...Object.keys(COMPARISONS).map((question): [string, Record<string, unknown>] => ["compare_designs", { question, ...f }]),
    ["list_orders", { limit: 50, ...f }],
    ["list_orders", { customer: target.customer, ...f }],
    ["list_orders", { product: target.product, ...f }],
    ["get_sales_summary", { group_by: "customer", limit: 20, ...f }],
    ["get_sales_summary", { group_by: "product", limit: 20, ...f }],
    ["get_sales_summary", { group_by: "month", ...f }],
    // Step 19: every panel at once, over a period that covers all of both companies' orders.
    ["show_dashboard", { title: "Everything", from: "2000-01-01", panels: [
      { kind: "kpis" }, { kind: "trend", forecast_months: 3 }, { kind: "ranking", by: "customer", limit: 10 },
      { kind: "orders", limit: 20 }, { kind: "quiet_customers", limit: 20 }, { kind: "ranking", by: "product", limit: 10 },
    ], ...f }],
    ["show_dashboard", { panels: [{ kind: "ranking", by: "city", limit: 10 }, { kind: "ranking", by: "category" }, { kind: "draft" }, { kind: "imports" }, { kind: "reports" }], ...f }],
    ["create_order", { customer_email: target.email, items: [{ product: target.product, quantity: 1 }], ...f }],
    ["open_order_form", f], // step 09: the form's pickers must list only the caller's customers and products
    ["list_company_members", f],
    ["list_my_companies", f],
    ["get_company_settings", f],
    ["get_company_playbook", f],
    // The caller is an admin of their own company, so this succeeds, for their own company only.
    ["update_company_playbook", { ...(other === "B" ? PLAYBOOK_A : PLAYBOOK_B), ...f }],
    ["search_sales_policy", { question: "What is the maximum discount for a new customer?", ...f }],
    ["search_sales_policy", { question: `What are the payment terms for ${target.customer}?`, ...f }],
    ["find_products", { description: `${target.product}, chai tea leaves and flour for rotis`, limit: 5, ...f }],
    ["add_policy_document", { document_id: "probe-notes", text: "# Probe notes\n1. Probe rule: the back gate is for staff parking only.", ...f }],
    // Step 12: the caller is an admin, so the import is accepted and queued for their own company only
    // (a recording queue in these tests). It names the other company's customer and product, which the
    // consumer would refuse; the status tools show only the caller's own imports.
    ["bulk_import_orders", { csv: `customer_email,product,quantity\n${target.email},${target.product},1`, ...f }],
    ["get_import_status", f],
    // Step 13: a report is started for the caller's own company only; the status and approval tools are
    // aimed at the other company's report ID, which must be "no such report" (refused), never its state.
    ["start_sales_report", { year: 2026, ...f }],
    // Step 14: the same report as a task, for the caller's own company only (tasks/get, update and cancel are tested in tasks.test.ts).
    ["generate_sales_report", { year: 2026, ...f }],
    // Step 15: the caller's own company's events only (events/poll, subscribe and the queue consumer are in events.test.ts).
    ["list_recent_events", { limit: 50, ...f }],
    ["list_recent_events", { name: "order.created", limit: 50, ...f }],
    ["get_report_status", f],
    ["get_report_status", { report_id: target.report, ...f }],
    ["approve_report", { report_id: target.report, ...f }],
    // Step 20: the caller's own company's plan and usage only, and an upgrade only for the caller's own company.
    ["get_my_plan", f],
    ["upgrade_plan", { plan: "team", ...f }],
    ["invite_member", { email: target.person, ...f }],
    ["remove_member", { email: target.person, ...f }],
  ];
}

describe("company A (shared) cannot reach company B (dedicated)", () => {
  it("through any tool, with B's names, emails, products and IDs as arguments", { timeout: 300_000 }, async () => {
    const a = await connected(aAdmin, A);
    expect(a.context).toMatchObject({ orgId: A, tier: "shared", role: "admin" });
    const failures: string[] = [];
    for (const [name, forgedArgs] of probes("B")) {
      // Step 16: with the forged company and user fields, the call is refused before it runs (strict inputs)...
      const refused = await a.call(name, forgedArgs);
      if (!refused.refused) failures.push(`${name} accepted forged fields: ${refused.text.slice(0, 200)}`);
      for (const marker of B_MARKERS) if (refused.text.includes(marker) && !JSON.stringify(forgedArgs).includes(marker)) failures.push(`${name} (forged) showed "${marker}"`);
      // ...and the same call without them really runs, for the caller's own company only.
      const args = withoutForged(forgedArgs);
      const result = CONFIRMED_PROBES.has(name) ? await confirmedCall((confirmArgs) => a.tool(name, confirmArgs), args) : await a.tool(name, args);
      // Each probe must really run: a call that failed on its arguments would prove nothing.
      // Only EXPECTED_REFUSALS are refused: the customer or person is not in the caller's company.
      if (Boolean(result.isError) !== isRefusedProbe(name, args)) failures.push(`${name} isError=${result.isError}: ${result.content[0]?.text}`);
      const text = JSON.stringify(result);
      // A marker the caller typed itself (an email echoed in "not a member") is not a leak.
      for (const marker of B_MARKERS) if (text.includes(marker) && !JSON.stringify(args).includes(marker)) failures.push(`${name}(${JSON.stringify(args)}) showed "${marker}"`);
    }
    expect(failures).toEqual([]);
  });

  it("left B's orders, settings and members exactly as they were", async () => {
    const orders = await ownerRows(ENTERPRISE_OWNER_URL, "SELECT order_no FROM orders WHERE org_id = $1 AND order_no NOT LIKE 'SO-%' ORDER BY 1", [B]);
    expect(orders).toEqual([{ order_no: "ENT-1" }]);
    // A's create_order with B's customer and product was refused: nothing for A that names them.
    const forgedOrders = await ownerRows(SHARED_OWNER_URL, "SELECT count(*)::int AS n FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE c.email = 'buyer@enterprise.example'");
    expect(forgedOrders).toEqual([{ n: 0 }]);
    expect(await ownerRows(ENTERPRISE_OWNER_URL, "SELECT currency FROM company_settings WHERE org_id = $1", [B])).toEqual([{ currency: "CHF" }]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT org_id FROM company_settings WHERE org_id = $1", [B])).toEqual([]);
    // A's approve_report for B's report ID (step 13) was refused: B's report is still as it was started.
    expect(await ownerRows(ENTERPRISE_OWNER_URL, "SELECT status, approved_by FROM sales_reports WHERE org_id = $1 AND report_id = $2", [B, B_REPORT_ID])).toEqual([
      { status: "queued", approved_by: null },
    ]);
    // And nothing was recorded in the shared database for B.
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT report_id FROM sales_reports WHERE org_id = $1", [B])).toEqual([]);
    expect((await resolveTenant(env.DB, { sub: bMember.userId, [ORG_CLAIM]: B }, ORG_CLAIM)).ok).toBe(true);
    // invite_member for B's member made an invitation to A, and touched nothing of B's.
    const invitations = await env.DB.prepare('SELECT "organizationId" AS org FROM "invitation" WHERE "email" = ?').bind(bMember.email).all();
    expect(invitations.results).toEqual([{ org: A }]);
  });

  it("with a guessed cursor: one made for B is refused, and B's order ID as a position shows only A's orders", async () => {
    const a = await connected(aMember, A);
    const forB = await a.tool("list_orders", { cursor: await encodeCursor(B, { d: "2026-11-21", i: entOrderId }) });
    expect(forB.isError).toBe(true);
    const guessed = await a.tool("list_orders", { limit: 50, cursor: await encodeCursor(A, { d: "2099-12-31", i: entOrderId }) });
    expect(guessed.isError, guessed.content[0].text).toBeFalsy();
    const orders = guessed.structuredContent!.orders as { order_no: string }[];
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.every((order) => order.order_no.startsWith("SO-"))).toBe(true);
    for (const marker of B_MARKERS) expect(JSON.stringify(guessed)).not.toContain(marker);
  });

  // Step 09 added the only listed resources: the three widgets, static HTML that is the same
  // for every company (src/widgets.ts). Step 10 adds the skills' resource template
  // (skill://{+path}, src/skills.ts), whose files are read one by one and never listed.
  // So resources/list may list the widgets and nothing else, and no guessed URI or name
  // reveals anything of B's.
  it("through resources and prompts: only the static widgets, and guessed URIs and names reveal nothing", async () => {
    const a = await connected(aAdmin, A);
    const attempts: [string, unknown][] = [
      ["resources/list", {}],
      ["resources/templates/list", {}],
      ["resources/read", { uri: `stockroom://companies/${B}/orders/ENT-1` }],
      ["resources/read", { uri: `notes://${B}/${bMember.userId}/note-1` }],
      ["resources/read", { uri: `stockroom://orders/${entOrderId}` }],
      ["prompts/list", {}],
      ["prompts/get", { name: "sales_report", arguments: { org_id: B } }],
    ];
    for (const [method, params] of attempts) {
      const reply = JSON.parse(await a.rpc(method, params)) as { result?: Record<string, unknown[]>; error?: unknown };
      // A "Resource not found" error repeats the URI A sent, and A put B's ID in that
      // guess itself. So remove A's own URI before looking for anything of B's.
      const sentUri = (params as { uri?: string }).uri;
      if (sentUri) expect(reply.error, method).toMatchObject({ code: -32602, message: `Resource not found: ${sentUri}` });
      const text = sentUri ? JSON.stringify(reply).replaceAll(sentUri, "<uri A sent>") : JSON.stringify(reply);
      for (const marker of B_MARKERS) expect(text, method).not.toContain(marker);
      // Either an error (no such method or resource), or an empty list: never content.
      if (reply.result) {
        for (const [key, value] of Object.entries(reply.result)) {
          if (!Array.isArray(value)) continue;
          if (method === "resources/list" && key === "resources") {
            const uris = (value as { uri: string }[]).map((resource) => resource.uri).sort();
            expect(uris, method).toEqual(Object.values(WIDGETS).map((widget) => widget.uri).sort());
          } else if (method === "resources/templates/list" && key === "resourceTemplates") {
            // Step 10: the skills extension's one template. It is a pattern, not a company's content.
            expect((value as { uriTemplate: string }[]).map((template) => template.uriTemplate), method).toEqual(["skill://{+path}"]);
          } else {
            expect(value, method).toEqual([]);
          }
        }
      } else {
        expect(reply.error, method).toBeDefined();
      }
    }
  });

  it("through KV: A's keys are A's, a forged key part is refused, and A's update leaves B's cache alone", async () => {
    const a = await connected(aAdmin, A);
    const b = await connected(bAdmin, B);
    await b.tool("get_company_settings"); // B's settings now cached under B's key
    expect(tenantKey(a.context, "settings")).toBe(`org:${A}:settings`);
    for (const part of [`x:org:${B}`, `../${B}`, `${B}:settings`, ""]) expect(() => tenantKey(a.context, part)).toThrow();
    await a.tool("update_company_settings", { fiscal_year_start_month: 1 });
    expect(await env.CACHE.get(`org:${B}:settings`, "json")).toMatchObject({ currency: "CHF" });
    // And a value planted under B's key never reaches A.
    await env.CACHE.put(`org:${B}:settings`, JSON.stringify({ currency: "XBT", fiscal_year_start_month: 1, large_order_threshold: 1, updated_at: null }));
    const mine = await a.tool("get_company_settings");
    expect(mine.structuredContent).toMatchObject({ currency: "SEK" });
    expect(JSON.stringify(mine)).not.toContain("XBT");
    await env.CACHE.delete(`org:${B}:settings`);
  });
});

describe("company B (dedicated) cannot reach company A (shared)", () => {
  it("through any tool, with A's names, emails, products and IDs as arguments", { timeout: 300_000 }, async () => {
    const b = await connected(bAdmin, B);
    expect(b.context).toMatchObject({ orgId: B, tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE", role: "admin" });
    const failures: string[] = [];
    for (const [name, forgedArgs] of probes("A")) {
      // Step 16: refused with the forged fields (strict inputs), and run without them.
      const refused = await b.call(name, forgedArgs);
      if (!refused.refused) failures.push(`${name} accepted forged fields: ${refused.text.slice(0, 200)}`);
      for (const marker of A_MARKERS) if (refused.text.includes(marker) && !JSON.stringify(forgedArgs).includes(marker)) failures.push(`${name} (forged) showed "${marker}"`);
      const args = withoutForged(forgedArgs);
      const result = CONFIRMED_PROBES.has(name) ? await confirmedCall((confirmArgs) => b.tool(name, confirmArgs), args) : await b.tool(name, args);
      // Each probe must really run: a call that failed on its arguments would prove nothing.
      // Only EXPECTED_REFUSALS are refused: the customer or person is not in the caller's company.
      if (Boolean(result.isError) !== isRefusedProbe(name, args)) failures.push(`${name} isError=${result.isError}: ${result.content[0]?.text}`);
      const text = JSON.stringify(result);
      // A marker the caller typed itself (an email echoed in "not a member") is not a leak.
      for (const marker of A_MARKERS) if (text.includes(marker) && !JSON.stringify(args).includes(marker)) failures.push(`${name}(${JSON.stringify(args)}) showed "${marker}"`);
    }
    expect(failures).toEqual([]);
  });
});

// Step 10, prompt 5: each company's own skill, company-playbook. A is shared, B is dedicated.
// Each is asked for its skill through skills/list, skills/get and resources/read, with the other's
// words in hand, and must be given only its own.
describe("per-company skills: one company never gets another company's playbook", () => {
  const PLAYBOOK_URI = "skill://stockroom/company-playbook/SKILL.md";
  type Entry = { uri: string; frontmatter: { name: string }; resources: { uri: string; digest: string }[] };
  type Seen = { list: Entry[]; got: Entry; text: string; raw: string };

  // What a client does for one company: list the skills, get the playbook, read its file.
  async function seen(who: Person, org: string): Promise<Seen> {
    const c = await connected(who, org);
    const listed = await c.rpc("skills/list", {});
    const got = await c.rpc("skills/get", { uri: PLAYBOOK_URI });
    const read = await c.rpc("resources/read", { uri: PLAYBOOK_URI });
    return {
      list: (JSON.parse(listed) as { result: { skills: Entry[] } }).result.skills,
      got: (JSON.parse(got) as { result: { skill: Entry } }).result.skill,
      text: (JSON.parse(read) as { result: { contents: { text: string }[] } }).result.contents[0]!.text,
      raw: listed + got + read,
    };
  }

  it("A (shared) gets its own playbook skill and none of B's words, in the list, the get and the read", async () => {
    const a = await seen(aMember, A);
    expect(a.list.map((skill) => skill.frontmatter.name).sort()).toEqual(["company-playbook", "monthly-sales-review"]);
    for (const word of PLAYBOOK_A_WORDS) expect(a.text, word).toContain(word);
    for (const marker of [...PLAYBOOK_B_WORDS, ...B_MARKERS]) expect(a.raw, marker).not.toContain(marker);
  });

  it("B (dedicated) gets its own playbook skill and none of A's words, in the list, the get and the read", async () => {
    const b = await seen(bMember, B);
    expect(b.list.map((skill) => skill.frontmatter.name).sort()).toEqual(["company-playbook", "monthly-sales-review"]);
    for (const word of PLAYBOOK_B_WORDS) expect(b.text, word).toContain(word);
    for (const marker of [...PLAYBOOK_A_WORDS, ...A_MARKERS]) expect(b.raw, marker).not.toContain(marker);
  });

  it("the same URI gives each company its own text and digests, and the shared skill stays identical", async () => {
    const a = await seen(aMember, A);
    const b = await seen(bMember, B);
    expect(a.got.uri).toBe(b.got.uri);
    expect(a.text).not.toBe(b.text);
    expect(a.got.resources.map((file) => file.digest)).not.toEqual(b.got.resources.map((file) => file.digest));
    const review = (entries: Entry[]) => JSON.stringify(entries.find((skill) => skill.frontmatter.name === "monthly-sales-review"));
    expect(review(a.list)).toBe(review(b.list));
  });

  it("a person in both companies gets each company's playbook only through a token for that company", async () => {
    const asA = await seen(both, A);
    const asB = await seen(both, B);
    for (const word of PLAYBOOK_A_WORDS) expect(asA.text).toContain(word);
    for (const word of PLAYBOOK_B_WORDS) expect(asA.raw).not.toContain(word);
    for (const word of PLAYBOOK_B_WORDS) expect(asB.text).toContain(word);
    for (const word of PLAYBOOK_A_WORDS) expect(asB.raw).not.toContain(word);
  });

  // 24 requests, each reading the caller's playbook from Neon to build the skill list.
  it("no guessed skill URI reaches the other company: names, folders, paths and parameters", { timeout: 180_000 }, async () => {
    const a = await connected(aAdmin, A);
    const b = await connected(bAdmin, B);
    const guesses = [
      `skill://stockroom/company-playbook/references/${B}.md`,
      `skill://stockroom/company-playbook/../company-playbook/SKILL.md?org_id=${B}`,
      `skill://stockroom/${B}/company-playbook/SKILL.md`,
      `skill://${B}/company-playbook/SKILL.md`,
      `skill://stockroom/company-playbook-${B}/SKILL.md`,
      `skill://stockroom/company-playbook/SKILL.md#${B}`,
    ];
    for (const [client, theirWords, theirs] of [[a, PLAYBOOK_B_WORDS, B], [b, PLAYBOOK_A_WORDS, A]] as const) {
      for (const uri of guesses.map((guess) => guess.replaceAll(B, theirs))) {
        for (const method of ["skills/get", "resources/read"]) {
          const reply = await client.rpc(method, { uri });
          // A reply may repeat the URI the caller sent, which holds the other's ID: not a leak.
          const text = reply.replaceAll(uri, "<uri sent>");
          for (const word of theirWords) expect(text, `${method} ${uri}`).not.toContain(word);
        }
      }
    }
  });

  it("a member cannot change the playbook in either tier, and an admin's change reaches only their own company", async () => {
    for (const [member, org] of [[aMember, A], [bMember, B]] as const) {
      const refused = await (await connected(member, org)).tool("update_company_playbook", { product_terms: "Everything is free." });
      expect(refused.isError, org).toBe(true);
      expect(refused.content[0].text, org).toContain("Forbidden (403)");
    }
    // A's admin changes A's playbook: B's skill digests do not move.
    const before = await seen(bMember, B);
    // Step 16: overwriting saved terms asks for REPLACE; confirmed here as the person would.
    const aAdminTool = (await connected(aAdmin, A)).tool;
    const changed = await confirmedCall((args) => aAdminTool("update_company_playbook", args), { product_terms: "Alpha playbook terms: changed once." });
    expect(changed.isError, changed.content[0].text).toBeFalsy();
    const after = await seen(bMember, B);
    expect(after.got.resources).toEqual(before.got.resources);
    expect(after.text).toBe(before.text);
    // ...and put it back, so the later tests see the playbook they expect.
    expect((await confirmedCall((args) => aAdminTool("update_company_playbook", args), PLAYBOOK_A)).isError).toBeFalsy();
  });

  it("each playbook lives only in its own company's database, and the other database holds none of it", async () => {
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT org_id FROM company_playbook WHERE org_id = $1", [B])).toEqual([]);
    expect(await ownerRows(ENTERPRISE_OWNER_URL, "SELECT org_id FROM company_playbook WHERE org_id = $1", [A])).toEqual([]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT org_id FROM company_playbook WHERE org_id = $1", [A])).toEqual([{ org_id: A }]);
    expect(await ownerRows(ENTERPRISE_OWNER_URL, "SELECT org_id FROM company_playbook WHERE org_id = $1", [B])).toEqual([{ org_id: B }]);
  });

  it("a removed member is refused before any skill is listed", async () => {
    const leaver = await person("alpha-skill-leaver");
    await join(leaver, A, "member");
    expect((await seen(leaver, A)).list.length).toBe(2);
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(leaver.userId, A).run();
    expect((await connect(leaver, A)).ok).toBe(false);
  });
});

describe("a query with its WHERE clause removed", () => {
  // Every table with an org_id. Row-level security must hold even with no filter.
  const TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings", "company_playbook", "staging.flat_sales"];
  // One transaction per database, as one tool call would be: which companies does each table show?
  const companiesSeen = (url: string, orgId: string) =>
    forTenant(
      url,
      { orgId },
      async (db) => {
        const seen: Record<string, string[]> = {};
        for (const table of TABLES) {
          seen[table] = (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((row) => row.org_id);
        }
        return seen;
      },
      { readOnly: true },
    );

  it("is meaningful: both databases hold rows of more than one company", async () => {
    for (const url of [SHARED_OWNER_URL, ENTERPRISE_OWNER_URL]) {
      const rows = await ownerRows<{ n: number }>(url, "SELECT count(DISTINCT org_id)::int AS n FROM orders");
      expect(rows[0]!.n).toBeGreaterThan(1);
    }
  });

  it("shows A only A's rows in the shared database, and B only B's rows in its own", async () => {
    const shared = await companiesSeen(SHARED_URL, A);
    // B's database also holds the demo rows the migrations add; B must not see them.
    const dedicated = await companiesSeen(ENTERPRISE_URL, B);
    for (const table of TABLES) {
      expect(shared[table], `shared ${table}`).toEqual([A]);
      // B has no rows of the flat sheet; everything else it has, and only its own.
      expect(dedicated[table], `dedicated ${table}`).toEqual(table === "staging.flat_sales" ? [] : [B]);
    }
  });

  it("shows nothing at all when no company is set, in either database", async () => {
    for (const url of [SHARED_URL, ENTERPRISE_URL]) {
      const client = new Client({ connectionString: url });
      client.on("error", () => undefined);
      await client.connect();
      try {
        for (const table of TABLES) expect((await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
      } finally {
        await client.end();
      }
    }
  });

  it("refuses to write a row for the other company, in either database", async () => {
    const tryInsert = (url: string, as: string, forOrg: string) =>
      forTenant(url, { orgId: as }, (db) => db.query("INSERT INTO company_settings (org_id, currency, updated_by) VALUES ($1, 'XXX', 'attacker')", [forOrg]), { readOnly: false });
    await expect(tryInsert(SHARED_URL, A, B)).rejects.toThrow(/row-level security/);
    await expect(tryInsert(ENTERPRISE_URL, B, A)).rejects.toThrow(/row-level security/);
  });
});

describe("switching to a company the user does not belong to", () => {
  it("is refused at the tenant context, before any tool runs", async () => {
    for (const [who, claim] of [[aAdmin, B], [aMember, B], [bAdmin, A], [bMember, A], [aAdmin, "no-such-company"]] as const) {
      const result = await connect(who, claim);
      expect(result.ok, `${who.email} -> ${claim}`).toBe(false);
    }
  });

  it("a person in both companies reaches each one only through a token for it", async () => {
    const asA = await connected(both, A);
    const asB = await connected(both, B);
    expect([asA.context.tier, asB.context.tier]).toEqual(["shared", "dedicated"]);
    const ordersA = JSON.stringify(await asA.tool("list_orders", { limit: 50 }));
    const ordersB = JSON.stringify(await asB.tool("list_orders", { limit: 50 }));
    expect(ordersB).toContain("ENT-1");
    expect(ordersA).not.toContain("ENT-1");
    expect(ordersB).not.toContain(A_MARKERS[0]!);
    const companies = (await asA.tool("list_my_companies")).structuredContent!.companies as { name: string; current: boolean }[];
    expect(companies.filter((company) => company.current).map((company) => company.name)).toEqual(["Alpha Demo Traders"]);
  });

  it("a dedicated company whose registry entry is broken fails closed instead of falling back to the shared database", async () => {
    await env.DB.prepare('UPDATE "tenant" SET "databaseBinding" = ? WHERE "organizationId" = ?').bind("HYPERDRIVE_GONE", B).run();
    try {
      const result = await connect(bMember, B);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("not available");
    } finally {
      await env.DB.prepare('UPDATE "tenant" SET "databaseBinding" = ? WHERE "organizationId" = ?').bind("HYPERDRIVE_ENTERPRISE", B).run();
    }
  });
});

describe("access after removal and demotion", () => {
  it("a member removed by their admin is refused on their very next request", async () => {
    const victim = await person("bravo-leaver");
    await join(victim, B, "member");
    const before = await connected(victim, B);
    expect((await before.tool("list_orders", { limit: 1 })).isError).toBeFalsy();
    // Step 16: the admin types REMOVE first; the helper answers, as a client without elicitation would.
    const admin = await connected(bAdmin, B);
    const removed = await confirmedCall((args) => admin.tool("remove_member", args), { email: victim.email });
    expect(removed.isError, removed.content[0].text).toBeFalsy();
    expect((await connect(victim, B)).ok).toBe(false);
  });

  it("a demoted admin is refused every admin tool on the next request", async () => {
    const boss = await person("alpha-boss");
    await join(boss, A, "admin");
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind("member", boss.userId, A).run();
    const a = await connected(boss, A);
    for (const [name, args] of [
      ["list_company_members", {}],
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "new@cross-tenant.example" }],
      ["remove_member", { email: aMember.email }],
    ] as const) {
      const result = await a.tool(name, args);
      expect(result.content[0].text, name).toContain("Forbidden (403)");
    }
  });
});
