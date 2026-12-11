// The cross-tenant suite: the test that matters most. A leak between companies fails the capstone outright.
//
// Two companies, each reached the way production reaches it: claims from a token -> resolveTenant (membership and
// role from D1, tier from the registry) -> the tenant router -> the tools. Only the token's signature check is
// skipped (that is Better Auth's, tested by the 401 tests). Both companies are on the shared tier (this capstone has
// no dedicated databases), so the policies of the one shared database are all that keeps them apart:
//   A = the demo company (test/fixtures.ts DEMO),
//   B = the other company, whose every name is unmistakable (OTHER), with its OWN PO-0001.
// Each side tries to reach the other through every tool, resource and prompt, with the other's names, SKU,
// supplier, emails and order number as arguments, and with forged company fields; with a query that has no WHERE
// clause; by claiming a company it does not belong to; and after removal or demotion. Every attempt must fail, and
// nothing of the other company may appear.
//
// The demo and other companies are only read here (the other test files count on their rows): the probes that
// write are aimed so they are refused, and the writes that succeed run in a company made for the test.
import { env } from "cloudflare:workers";
import { Client as PgClient } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/auth-options";
import { forTenant } from "../../src/tenant";
import { resolveTenant, type TenantContext } from "../../src/tenancy/context";
import { tenantKey } from "../../src/tenancy/names";
import { inventoryDatabaseFor } from "../../src/tenancy/router";
import { WIDGETS } from "../../src/widgets";
import { confirmedCall } from "../context";
import { DEMO, DEMO_COMPANY, INJECTION, OTHER, OTHER_COMPANY, OTHER_SECRETS } from "../fixtures";
import { as, asOwner, callerOf, DATABASE_URL, freshCompany, textOf, type ToolResult } from "../mcp";

const A = DEMO_COMPANY;
const B = OTHER_COMPANY;
const A_NAME = "Alpha Demo Traders";
const B_NAME = "Bravo Other Holdings";
// What the Worker's one Hyperdrive binding points at, in this test run.
const BINDINGS = { HYPERDRIVE: { connectionString: DATABASE_URL } };

// Every way a tool call might try to name another company. No tool has such a field, and every input schema is
// strict, so a call that carries one is refused before it runs.
const forged = (org: string) => ({ org_id: org, orgId: org, organizationId: org, company: org, tenant_id: org, user_id: "x" });

// ---------- People and companies in the test D1 ----------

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

type Session = ReturnType<typeof as> & { context: TenantContext };
type Connected = { ok: true; session: Session } | { ok: false; message: string };

async function connect(who: Person, orgClaim: string): Promise<Connected> {
  const resolved = await resolveTenant(env.DB, { sub: who.userId, [ORG_CLAIM]: orgClaim }, ORG_CLAIM);
  if (!resolved.ok) return resolved;
  const route = inventoryDatabaseFor(BINDINGS, resolved.context);
  if (!route.ok) return route;
  return { ok: true, session: { context: resolved.context, ...as(resolved.context, { databaseUrl: route.connectionString }) } };
}

async function connected(who: Person, orgClaim: string): Promise<Session> {
  const result = await connect(who, orgClaim);
  if (!result.ok) throw new Error(`expected to connect, got: ${result.message}`);
  return result.session;
}

// A call that may be refused either as a tool error or as a JSON-RPC error (invalid params). text is the whole reply.
async function attempt(client: Session, name: string, args: Record<string, unknown>): Promise<{ refused: boolean; text: string }> {
  const reply = await client.rpc<ToolResult>("tools/call", { name, arguments: args });
  return { refused: Boolean(reply.error) || Boolean(reply.result?.isError), text: JSON.stringify(reply) };
}

// Each company's rows, as the owner sees them (past the policies), for "nothing changed" checks. The audit log is
// left out: every tool call adds a row for the caller's own company, by design.
const BUSINESS_TABLES = ["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "company_settings"];
async function snapshot(orgId: string): Promise<Record<string, string[]>> {
  return asOwner(async (owner) => {
    const rows: Record<string, string[]> = {};
    for (const table of BUSINESS_TABLES) {
      rows[table] = (await owner.query<{ r: string }>(`SELECT row_to_json(t)::text AS r FROM public.${table} t WHERE org_id = $1 ORDER BY 1`, [orgId])).rows.map((row) => row.r);
    }
    return rows;
  });
}

// ---------- The two companies ----------

let aAdmin: Person, aMember: Person, bAdmin: Person, bMember: Person, both: Person;
// Text that exists only in one company. If it shows up in the other's answers, that is a leak.
let A_MARKERS: string[];
let B_MARKERS: string[];
let A_BEFORE: Record<string, string[]>;
let B_BEFORE: Record<string, string[]>;

beforeAll(async () => {
  const now = new Date().toISOString();
  for (const [id, name] of [[A, A_NAME], [B, B_NAME]] as const) {
    await env.DB.prepare('INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(id, name, `cross-${id}`, now)
      .run();
  }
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

  A_MARKERS = [
    ...DEMO.suppliers.flatMap((s) => [s.name, ...(s.email ? [s.email] : [])]),
    ...DEMO.products.flatMap((p) => [p.name, p.sku]),
    ...DEMO.movements!.flatMap((m) => (m.note ? [m.note] : [])),
    ...DEMO.purchase_orders!.flatMap((po) => (po.note ? [po.note] : [])),
    INJECTION,
    aAdmin.email,
    aMember.email,
    A_NAME,
  ];
  B_MARKERS = [...OTHER_SECRETS, bAdmin.email, bMember.email, B_NAME];
  A_BEFORE = await snapshot(A);
  B_BEFORE = await snapshot(B);
});

// The other company's identifiers, and the attacker's own, for the probes.
interface Target {
  org: string;
  sku: string;
  product: string;
  supplier: string;
  supplierEmail: string;
  category: string;
  po: string; // an order number that exists in the target company
  person: string; // a member's email
}
const targetA = (): Target => ({
  org: A,
  sku: "RICE-5KG",
  product: "Basmati Rice 5kg",
  supplier: "Karachi Rice Traders",
  supplierEmail: "orders@karachirice.example",
  category: "Rice",
  po: "PO-0002", // A's submitted order (B has no PO-0002)
  person: aMember.email,
});
const targetB = (): Target => ({
  org: B,
  sku: OTHER.sku,
  product: OTHER.product,
  supplier: OTHER.supplier,
  supplierEmail: OTHER.supplierEmail,
  category: "Secret Category",
  po: "PO-0001", // B's submitted order; A has its own, received PO-0001
  person: bMember.email,
});
const own = (org: string) => (org === A ? { sku: "RICE-5KG", supplier: "Karachi Rice Traders" } : { sku: OTHER.sku, supplier: OTHER.supplier });

// Every tool, with arguments aimed at the other company, and whether the call (without forged fields) is refused.
// The caller is a manager of their own company: the strongest position to attack from. Every write here is aimed
// so it is refused (the other company's SKU, supplier or order is unknown in the caller's company), so neither
// company's rows change; the writes that succeed are tested below, in a company made for the test.
function probes(attacker: string, t: Target): { name: string; args: Record<string, unknown>; refused: boolean; confirm?: boolean }[] {
  const mine = own(attacker);
  // PO-0001 in A is A's own (received): reading it is fine and shows A's order; acting on it is refused by its status.
  const poReadable = attacker === A && t.po === "PO-0001";
  return [
    { name: "show_stock", args: {}, refused: false },
    { name: "show_stock", args: { search: t.sku }, refused: false },
    { name: "show_stock", args: { search: t.product }, refused: false },
    { name: "show_stock", args: { category: t.category }, refused: false },
    { name: "list_suppliers", args: {}, refused: false },
    { name: "list_stock_movements", args: { limit: 200 }, refused: false },
    { name: "list_stock_movements", args: { sku: t.sku }, refused: true },
    { name: "record_stock_movement", args: { sku: t.sku, kind: "sale", quantity: 1 }, refused: true },
    { name: "record_stock_movement", args: { sku: t.sku, kind: "receipt", quantity: 1000 }, refused: true },
    { name: "record_stock_count", args: { sku: t.sku, counted: 0 }, refused: true },
    { name: "add_product", args: { sku: t.sku, name: t.product, unit_cost: 1, supplier: t.supplier }, refused: true },
    { name: "update_product", args: { sku: t.sku, unit_cost: 1, active: false }, refused: true },
    // Pointing the attacker's own product at the other company's supplier.
    { name: "update_product", args: { sku: mine.sku, supplier: t.supplier }, refused: true },
    { name: "open_reorder_form", args: {}, refused: false },
    { name: "create_purchase_order", args: { supplier: t.supplier, lines: [{ sku: mine.sku, quantity: 1 }] }, refused: true },
    { name: "create_purchase_order", args: { supplier: mine.supplier, lines: [{ sku: t.sku, quantity: 1 }] }, refused: true },
    { name: "get_purchase_order", args: { po_no: t.po }, refused: !poReadable },
    { name: "get_purchase_order", args: { po_no: t.po.toLowerCase() }, refused: !poReadable },
    { name: "list_purchase_orders", args: { limit: 200 }, refused: false },
    { name: "list_purchase_orders", args: { status: "submitted" }, refused: false },
    { name: "approve_purchase_order", args: { po_no: t.po }, refused: true, confirm: true },
    { name: "receive_purchase_order", args: { po_no: t.po }, refused: true },
    { name: "cancel_purchase_order", args: { po_no: t.po }, refused: true, confirm: true },
    { name: "show_inventory_dashboard", args: { days: 90 }, refused: false },
    { name: "list_company_members", args: {}, refused: false },
    { name: "list_my_companies", args: {}, refused: false },
    { name: "get_company_settings", args: {}, refused: false },
    { name: "get_my_plan", args: {}, refused: false },
    // Every company is on the Team plan in these tests (testBilling), so there is nothing to upgrade to.
    { name: "upgrade_plan", args: { plan: "team" }, refused: true },
    // An invitation is made for the caller's own company only (the person is not a member of it yet).
    { name: "invite_member", args: { email: t.person }, refused: false },
    // Confirmed as the admin would: then refused, because the person is not a member of the caller's company.
    { name: "remove_member", args: { email: t.person }, refused: true, confirm: true },
  ];
}

// Runs every probe twice: with the forged company fields (refused before it runs) and without them (it really
// runs, for the caller's own company only). Returns every failure found.
async function sweep(client: Session, attacker: string, target: Target, theirMarkers: string[]): Promise<string[]> {
  const failures: string[] = [];
  // A marker the caller typed itself (an SKU echoed in "No product with SKU ...") is not a leak.
  const leaks = (text: string, args: Record<string, unknown>) => theirMarkers.filter((marker) => text.includes(marker) && !JSON.stringify(args).includes(marker));
  for (const probe of probes(attacker, target)) {
    const label = `${probe.name} ${JSON.stringify(probe.args)}`;
    const forgedArgs = { ...probe.args, ...forged(target.org) };
    const refused = await attempt(client, probe.name, forgedArgs);
    if (!refused.refused) failures.push(`${label} accepted forged company fields: ${refused.text.slice(0, 300)}`);
    for (const marker of leaks(refused.text, forgedArgs)) failures.push(`${label} (forged) showed "${marker}"`);

    const result = probe.confirm ? await confirmedCall((args) => client.tool(probe.name, args), probe.args) : await client.tool(probe.name, probe.args);
    // Each probe must really run: a call that failed on its arguments would prove nothing.
    if (Boolean(result.isError) !== probe.refused) failures.push(`${label} isError=${String(result.isError)}: ${textOf(result).slice(0, 300)}`);
    for (const marker of leaks(JSON.stringify(result), probe.args)) failures.push(`${label} showed "${marker}"`);
  }
  return failures;
}

describe("company A cannot reach company B", () => {
  // About sixty requests, each with its own connections to Neon.
  it("through any tool, with B's names, SKU, supplier, emails and PO-0001 as arguments", { timeout: 600_000 }, async () => {
    const a = await connected(aAdmin, A);
    expect(a.context).toMatchObject({ orgId: A, tier: "shared", databaseBinding: null, role: "admin" });
    expect(await sweep(a, A, targetB(), B_MARKERS)).toEqual([]);
  });

  it("B's PO-0001 is never returned to A: A's PO-0001 is A's own, different order", async () => {
    const a = await connected(aMember, A);
    const card = await a.ok<{ purchase_order: { po_no: string; supplier: string; status: string; note: string | null; lines: { sku: string; quantity: number }[] } }>(
      "get_purchase_order",
      { po_no: "PO-0001" },
    );
    expect(card.purchase_order).toMatchObject({ po_no: "PO-0001", supplier: "Karachi Rice Traders", status: "received", note: null });
    expect(card.purchase_order.lines).toEqual([expect.objectContaining({ sku: "RICE-5KG", quantity: 50 })]);
    const listed = await a.ok<{ orders: { po_no: string; supplier: string }[] }>("list_purchase_orders", { limit: 200 });
    expect(listed.orders.filter((order) => order.po_no === "PO-0001")).toEqual([expect.objectContaining({ supplier: "Karachi Rice Traders" })]);
    expect(listed.orders.map((order) => order.supplier)).not.toContain(OTHER.supplier);
  });

  // Step 9 added the only listed resources: the widgets, static HTML that is the same for every company
  // (src/widgets.ts). The server registers no prompts. So resources/list may list the widgets and nothing else, a
  // widget reads the same for both companies, and no guessed URI or name reveals anything of B's.
  it("through resources and prompts: only the static widgets, and guessed URIs and names reveal nothing", async () => {
    const a = await connected(aAdmin, A);
    const b = await connected(bAdmin, B);
    const attempts: [string, Record<string, unknown>][] = [
      ["resources/list", {}],
      ["resources/templates/list", {}],
      ["resources/read", { uri: `stockroom://companies/${B}/purchase-orders/PO-0001` }],
      ["resources/read", { uri: `ui://stockroom/${B}/po-card.html` }],
      ["resources/read", { uri: `ui://stockroom/po-card.html?org_id=${B}` }],
      ["resources/read", { uri: `stockroom://products/${OTHER.sku}` }],
      ["prompts/list", {}],
      ["prompts/get", { name: "inventory_report", arguments: { org_id: B } }],
    ];
    for (const [method, params] of attempts) {
      const reply = await a.rpc<Record<string, unknown>>(method, params);
      // A "not found" error may repeat the URI A sent, and A put B's names in that guess itself. So remove A's own
      // URI before looking for anything of B's.
      const sentUri = params.uri as string | undefined;
      const text = sentUri ? JSON.stringify(reply).replaceAll(sentUri, "<uri A sent>") : JSON.stringify(reply);
      for (const marker of B_MARKERS) expect(text, `${method} ${JSON.stringify(params)}`).not.toContain(marker);
      if (sentUri || method === "prompts/get") {
        expect(reply.error, `${method} ${JSON.stringify(params)}`).toBeDefined();
        continue;
      }
      // Either an error (no such method), or a list: the widgets, or nothing.
      if (!reply.result) {
        expect(reply.error, method).toBeDefined();
        continue;
      }
      for (const [key, value] of Object.entries(reply.result)) {
        if (!Array.isArray(value)) continue;
        if (method === "resources/list" && key === "resources") {
          expect((value as { uri: string }[]).map((resource) => resource.uri).sort(), method).toEqual(Object.values(WIDGETS).map((widget) => widget.uri).sort());
        } else {
          expect(value, `${method} ${key}`).toEqual([]);
        }
      }
    }
    // Every widget is the same static file for both companies: it holds no company's data.
    for (const widget of Object.values(WIDGETS)) {
      const fromA = await a.rpc<{ contents: { text: string }[] }>("resources/read", { uri: widget.uri });
      const fromB = await b.rpc<{ contents: { text: string }[] }>("resources/read", { uri: widget.uri });
      expect(fromA.result?.contents[0]?.text, widget.uri).toBeTruthy();
      expect(fromA.result, widget.uri).toEqual(fromB.result);
    }
  });

  it("through KV: each company's key is its own, a forged key part is refused, and one company's update leaves the other's cache alone", async () => {
    const a = await connected(aMember, A);
    const b = await connected(bMember, B);
    expect(tenantKey(a.context, "settings")).toBe(`org:${A}:settings`);
    expect(tenantKey(b.context, "settings")).toBe(`org:${B}:settings`);
    for (const part of [`x:org:${B}`, `../${B}`, `${B}:settings`, "", "a/b"]) expect(() => tenantKey(a.context, part), part).toThrow();

    // B's settings are now cached under B's key, A's (the defaults) under A's.
    expect(await b.ok("get_company_settings")).toMatchObject({ currency: OTHER.currency, po_approval_threshold: OTHER.threshold });
    expect(await a.ok("get_company_settings")).toMatchObject({ currency: "PKR", po_approval_threshold: 50000 });
    expect(await env.CACHE.get(`org:${B}:settings`, "json")).toMatchObject({ currency: OTHER.currency });
    expect(await env.CACHE.get(`org:${A}:settings`, "json")).toMatchObject({ currency: "PKR" });

    // A manager of a third company changes its settings: only that company's key is dropped.
    const third = await freshCompany({ suppliers: [], products: [] });
    expect((await as(callerOf(third, "admin")).tool("update_company_settings", { currency: "EUR" })).isError).toBeFalsy();
    expect(await env.CACHE.get(`org:${B}:settings`, "json")).toMatchObject({ currency: OTHER.currency });
    expect(await env.CACHE.get(`org:${A}:settings`, "json")).toMatchObject({ currency: "PKR" });

    // And a value planted under B's key never reaches A.
    await env.CACHE.put(`org:${B}:settings`, JSON.stringify({ currency: "XBT", po_approval_threshold: 1, updated_at: null }));
    try {
      const mine = await a.tool("get_company_settings");
      expect(mine.structuredContent).toMatchObject({ currency: "PKR", cached: true });
      expect(JSON.stringify(mine)).not.toContain("XBT");
    } finally {
      await env.CACHE.delete(`org:${B}:settings`);
    }
  });
});

describe("company B cannot reach company A", () => {
  it("through any tool, with A's names, SKU, supplier, emails and PO numbers as arguments", { timeout: 600_000 }, async () => {
    const b = await connected(bAdmin, B);
    expect(b.context).toMatchObject({ orgId: B, tier: "shared", databaseBinding: null, role: "admin" });
    expect(await sweep(b, B, targetA(), A_MARKERS)).toEqual([]);
  });

  it("B sees its own PO-0001, never A's", async () => {
    const b = await connected(bMember, B);
    const card = await b.ok<{ purchase_order: { supplier: string; status: string; note: string | null }; currency: string }>("get_purchase_order", { po_no: "PO-0001" });
    expect(card.purchase_order).toMatchObject({ supplier: OTHER.supplier, status: "submitted", note: OTHER.poNote });
    expect(card.currency).toBe(OTHER.currency);
    expect(JSON.stringify(card)).not.toContain("Karachi Rice Traders");
  });
});

describe("writes that succeed stay in the writer's own company", () => {
  // A company made for this test with the demo company's data (and its own PO-0001), so the demo company itself is
  // never changed. It uses B's names for its own new rows: allowed, and they must never touch or merge with B's.
  it("a supplier, product, movement, order and settings named like B's land only in the writer's company", { timeout: 180_000 }, async () => {
    const writer = await freshCompany(DEMO);
    const manager = as(callerOf(writer, "admin"));
    const bStaff = as(callerOf(B, "member"));
    const bStockBefore = (await bStaff.ok<{ rows: { sku: string; on_hand: number }[] }>("show_stock", { search: OTHER.sku })).rows;
    expect(bStockBefore).toEqual([expect.objectContaining({ sku: OTHER.sku, on_hand: 3 })]);

    expect((await manager.tool("add_supplier", { name: OTHER.supplier, email: OTHER.supplierEmail })).isError).toBeFalsy();
    expect((await manager.tool("add_product", { sku: OTHER.sku, name: OTHER.product, unit_cost: 5, supplier: OTHER.supplier, opening_stock: 2 })).isError).toBeFalsy();
    expect((await manager.tool("record_stock_movement", { sku: OTHER.sku, kind: "sale", quantity: 1 })).isError).toBeFalsy();
    const po = await manager.ok<{ purchase_order: { po_no: string; supplier: string; total: number } }>("create_purchase_order", {
      supplier: OTHER.supplier,
      lines: [{ sku: OTHER.sku, quantity: 1 }],
    });
    // The writer's next number after its own PO-0003, not B's.
    expect(po.purchase_order).toMatchObject({ po_no: "PO-0004", supplier: OTHER.supplier, total: 5 });
    expect((await manager.tool("update_company_settings", { currency: "EUR", po_approval_threshold: 123 })).isError).toBeFalsy();

    // The writer sees its own copy (2 in, 1 sold), never B's 3 added to it.
    expect((await manager.ok<{ rows: { sku: string; on_hand: number }[] }>("show_stock", { search: OTHER.sku })).rows).toEqual([
      expect.objectContaining({ sku: OTHER.sku, on_hand: 1 }),
    ]);
    expect((await manager.ok<{ purchase_order: { supplier: string } }>("get_purchase_order", { po_no: "PO-0001" })).purchase_order.supplier).toBe("Karachi Rice Traders");
    // And B sees exactly what it had.
    expect((await bStaff.ok<{ rows: unknown[] }>("show_stock", { search: OTHER.sku })).rows).toEqual(bStockBefore);
    expect(await bStaff.ok("get_company_settings")).toMatchObject({ currency: OTHER.currency, po_approval_threshold: OTHER.threshold });
    const bOrders = await bStaff.ok<{ orders: { po_no: string }[] }>("list_purchase_orders", { limit: 200 });
    expect(bOrders.orders.map((order) => order.po_no)).toEqual(["PO-0001"]);
  });
});

describe("a query with its WHERE clause removed", () => {
  // Every table with an org_id. Row-level security must hold even with no filter.
  const TABLES = [...BUSINESS_TABLES, "audit_log", "company_plan", "checkout_sessions", "billing_events"];
  // One transaction, as one tool call would be: which companies does each table show?
  const companiesSeen = (orgId: string) =>
    forTenant(
      DATABASE_URL,
      { orgId },
      async (db) => {
        const seen: Record<string, string[]> = {};
        for (const table of TABLES) seen[table] = (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM public.${table}`)).rows.map((row) => row.org_id);
        return seen;
      },
      { readOnly: true },
    );
  const ownerSees = (orgId: string) =>
    asOwner(async (owner) => {
      const has: Record<string, boolean> = {};
      for (const table of TABLES) has[table] = (await owner.query(`SELECT 1 FROM public.${table} WHERE org_id = $1 LIMIT 1`, [orgId])).rows.length > 0;
      return has;
    });

  it("is meaningful: the database holds rows of both companies in every inventory table", async () => {
    const [a, b] = [await ownerSees(A), await ownerSees(B)];
    for (const table of ["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines"]) {
      expect([a[table], b[table]], table).toEqual([true, true]);
    }
    expect(b.company_settings).toBe(true);
  });

  it("shows A only A's rows, and B only B's", async () => {
    for (const org of [A, B]) {
      const seen = await companiesSeen(org);
      const has = await ownerSees(org);
      for (const table of TABLES) expect(seen[table], `${org} ${table}`).toEqual(has[table] ? [org] : []);
    }
  });

  it("shows nothing at all when no company is set", async () => {
    const counts = await (async () => {
      const client = new PgClient({ connectionString: DATABASE_URL });
      client.on("error", () => undefined);
      await client.connect();
      try {
        const n: Record<string, number> = {};
        for (const table of TABLES) n[table] = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0]!.n;
        return n;
      } finally {
        await client.end();
      }
    })();
    for (const table of TABLES) expect(counts[table], table).toBe(0);
  });

  it("refuses to write a row for the other company, and changes none of its rows", async () => {
    const tryInsert = (as: string, forOrg: string) =>
      forTenant(DATABASE_URL, { orgId: as }, (db) => db.query("INSERT INTO public.company_settings (org_id, currency, updated_by) VALUES ($1, 'XXX', 'attacker')", [forOrg]), {
        readOnly: false,
      });
    await expect(tryInsert(A, B)).rejects.toThrow(/row-level security/);
    await expect(tryInsert(B, A)).rejects.toThrow(/row-level security/);
    // B's PO-0001 is submitted; an UPDATE with no company filter, run as A, reaches only A's (received) PO-0001,
    // which its status filter skips, so it changes nothing at all. Rolled back either way.
    class Undo {
      constructor(readonly changed: number | null) {}
    }
    const changed = await forTenant(
      DATABASE_URL,
      { orgId: A },
      async (db) => {
        const result = await db.query("UPDATE public.purchase_orders SET status = 'cancelled', cancelled_by = 'attacker', cancelled_at = now() WHERE po_no = 'PO-0001' AND status = 'submitted'");
        throw new Undo(result.rowCount);
      },
      { readOnly: false },
    ).catch((error: unknown) => {
      if (error instanceof Undo) return error.changed;
      throw error;
    });
    expect(changed).toBe(0);
  });
});

describe("switching to a company the user does not belong to", () => {
  it("is refused at the tenant context, before any tool runs", async () => {
    for (const [who, claim] of [[aAdmin, B], [aMember, B], [bAdmin, A], [bMember, A], [aAdmin, "no-such-company"], [aAdmin, ""]] as const) {
      const result = await connect(who, claim);
      expect(result.ok, `${who.email} -> ${claim}`).toBe(false);
    }
  });

  it("a person in both companies reaches each one only through a token for it", async () => {
    const asA = await connected(both, A);
    const asB = await connected(both, B);
    expect([asA.context.orgId, asB.context.orgId]).toEqual([A, B]);
    const poA = await asA.ok<{ purchase_order: { supplier: string } }>("get_purchase_order", { po_no: "PO-0001" });
    const poB = await asB.ok<{ purchase_order: { supplier: string } }>("get_purchase_order", { po_no: "PO-0001" });
    expect(poA.purchase_order.supplier).toBe("Karachi Rice Traders");
    expect(poB.purchase_order.supplier).toBe(OTHER.supplier);
    const stockA = JSON.stringify(await asA.tool("show_stock", { limit: 200 }));
    const stockB = JSON.stringify(await asB.tool("show_stock", { limit: 200 }));
    for (const marker of B_MARKERS) expect(stockA, marker).not.toContain(marker);
    for (const marker of A_MARKERS) expect(stockB, marker).not.toContain(marker);
    const companies = (await asA.ok<{ companies: { name: string; current: boolean }[] }>("list_my_companies")).companies;
    expect(companies.filter((company) => company.current).map((company) => company.name)).toEqual([A_NAME]);
    expect(companies.map((company) => company.name).sort()).toEqual([A_NAME, B_NAME].sort());
  });
});

describe("access after removal and demotion", () => {
  it("a member removed by their manager is refused on their very next request", async () => {
    const victim = await person("bravo-leaver");
    await join(victim, B, "member");
    const before = await connected(victim, B);
    expect((await before.tool("show_stock", { limit: 1 })).isError).toBeFalsy();
    // The manager types REMOVE first; the helper answers, as a client without elicitation would.
    const boss = await person("bravo-boss");
    await join(boss, B, "admin");
    const admin = await connected(boss, B);
    const removed = await confirmedCall((args) => admin.tool("remove_member", args), { email: victim.email });
    expect(removed.isError, textOf(removed)).toBeFalsy();
    const after = await connect(victim, B);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.message).toContain("not a member");
  });

  it("a demoted manager is refused every manager tool on the next request", async () => {
    const boss = await person("alpha-boss");
    await join(boss, A, "admin");
    expect((await connected(boss, A)).context.role).toBe("admin");
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind("member", boss.userId, A).run();
    const a = await connected(boss, A);
    expect(a.context.role).toBe("member");
    for (const [name, args] of [
      ["list_company_members", {}],
      ["update_company_settings", { currency: "USD" }],
      ["invite_member", { email: "new@cross-tenant.example" }],
      ["remove_member", { email: aMember.email }],
      ["add_product", { sku: "DEMOTED-1", name: "Demoted", unit_cost: 1 }],
      ["update_product", { sku: "RICE-5KG", unit_cost: 1 }],
      ["add_supplier", { name: "Demoted Supplier" }],
      ["approve_purchase_order", { po_no: "PO-0002" }],
      ["cancel_purchase_order", { po_no: "PO-0002" }],
      ["upgrade_plan", { plan: "team" }],
    ] as const) {
      const result = await a.tool(name, args);
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toContain("Forbidden (403)");
    }
  });
});

describe("afterwards", () => {
  it("left both companies' rows exactly as they were, and put nothing of A's in B or B's in A", async () => {
    expect(await snapshot(B)).toEqual(B_BEFORE);
    expect(await snapshot(A)).toEqual(A_BEFORE);
    // A's refused attempts with B's names left no row in A that names them, and the reverse.
    const crossed = await asOwner(
      async (owner) =>
        (
          await owner.query(
            `SELECT 'supplier' AS kind, org_id FROM public.suppliers WHERE (org_id = $1 AND name = $3) OR (org_id = $2 AND name = 'Karachi Rice Traders')
             UNION ALL SELECT 'product', org_id FROM public.products WHERE (org_id = $1 AND sku = $4) OR (org_id = $2 AND sku = 'RICE-5KG')`,
            [A, B, OTHER.supplier, OTHER.sku],
          )
        ).rows,
    );
    expect(crossed).toEqual([]);
    // Membership is untouched: B's member can still connect, and each invitation was made for the inviter's company.
    expect((await resolveTenant(env.DB, { sub: bMember.userId, [ORG_CLAIM]: B }, ORG_CLAIM)).ok).toBe(true);
    expect((await resolveTenant(env.DB, { sub: aMember.userId, [ORG_CLAIM]: A }, ORG_CLAIM)).ok).toBe(true);
    const invitedB = await env.DB.prepare('SELECT "organizationId" AS org FROM "invitation" WHERE "email" = ?').bind(bMember.email).all();
    expect(invitedB.results).toEqual([{ org: A }]);
    const invitedA = await env.DB.prepare('SELECT "organizationId" AS org FROM "invitation" WHERE "email" = ?').bind(aMember.email).all();
    expect(invitedA.results).toEqual([{ org: B }]);
  });
});
