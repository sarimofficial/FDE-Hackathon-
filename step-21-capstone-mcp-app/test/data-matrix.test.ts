// Proving the data stays apart (book lessons 19.10 and 19.12).
//
// 1. The DATA MATRIX acts as one company (A = the demo company) through forTenant and stockroom_app, exactly as a
//    tool does, against EVERY table with an org_id: it must see all of A's rows, none of anyone else's, and be
//    refused when it tries to write a row for another company (B) or change one of B's rows.
// 2. The QUERY CHECK runs every fixed query of src/inventory.ts (and the settings, audit and billing ones) twice with
//    company A's parameters: once as stockroom_app under row-level security, and once as the owner, who bypasses
//    it. If a query filters by org_id itself, both answers match. If it forgot, the owner's answer includes another
//    company's rows. The parameters aim at B's own SKU, supplier and PO-0001, so a missing filter shows.
// 3. Three PLANTED BUGS show what each check catches. Each is planted in this run's own test database and removed
//    again (test files run one at a time, vitest.config.ts):
//    - a policy whose WITH CHECK is true: the matrix catches it;
//    - a query run outside forTenant: the matrix catches it (it sees nothing);
//    - a tool query with no org_id filter: the matrix CANNOT catch it, because row-level security still hides B's
//      rows; the query check does.
// 4. Every read tool, as company A, shows nothing of B, and the things row-level security does not cover
//    (SECURITY DEFINER functions, views, unforced policies, TRUNCATE) are checked in the catalog.
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import * as inventory from "../src/inventory";
import { AUDIT_INSERT_SQL, AUDIT_RECENT_SQL } from "../src/audit";
import { CHECKOUT_PLAN_SQL, LAST_EVENT_SQL, PLAN_SQL } from "../src/billing/store";
import { GET_SETTINGS_SQL, UPSERT_SETTINGS_SQL } from "../src/settings";
import { forTenant } from "../src/tenant";
import { DEMO_COMPANY, OTHER, OTHER_COMPANY, OTHER_SECRETS } from "./fixtures";
import { as, asOwner, callerOf, DATABASE_URL, textOf } from "./mcp";

const A = DEMO_COMPANY;
const B = OTHER_COMPANY;

// Every table with an org_id, so every table a policy must cover.
const TABLES = [
  "public.audit_log",
  "public.billing_events",
  "public.checkout_sessions",
  "public.company_plan",
  "public.company_settings",
  "public.products",
  "public.purchase_order_lines",
  "public.purchase_orders",
  "public.stock_movements",
  "public.suppliers",
];

async function connect(url: string): Promise<Client> {
  const client = new Client({ connectionString: url });
  // Once closed, the Workers runtime reports "socket has been closed" as an error event.
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

// How the matrix reaches the database as company A: a function that runs work on a connection. The real one is
// forTenant; the planted bug below swaps in another.
type Open = <T>(work: (db: Client) => Promise<T>) => Promise<T>;
const throughForTenant: Open = (work) => forTenant(DATABASE_URL, { orgId: A }, work, { readOnly: false });

// IDs the checks aim at, read as the owner: B's supplier, product and PO-0001, and A's own.
interface Ids {
  bSupplier: string;
  bProduct: string;
  bPo: string;
  aSupplier: string;
  aProduct: string;
  aSubmittedPo: string;
}

async function ids(): Promise<Ids> {
  return asOwner(async (db) => {
    const one = async (sql: string, params: unknown[]) => {
      const rows = (await db.query<{ id: string }>(sql, params)).rows;
      if (rows.length !== 1) throw new Error(`expected one row for ${sql} ${JSON.stringify(params)}, got ${rows.length}`);
      return rows[0]!.id;
    };
    return {
      bSupplier: await one("SELECT supplier_id AS id FROM public.suppliers WHERE org_id = $1 AND name = $2", [B, OTHER.supplier]),
      bProduct: await one("SELECT product_id AS id FROM public.products WHERE org_id = $1 AND sku = $2", [B, OTHER.sku]),
      bPo: await one("SELECT po_id AS id FROM public.purchase_orders WHERE org_id = $1 AND po_no = 'PO-0001'", [B]),
      aSupplier: await one("SELECT supplier_id AS id FROM public.suppliers WHERE org_id = $1 AND name = 'Karachi Rice Traders'", [A]),
      aProduct: await one("SELECT product_id AS id FROM public.products WHERE org_id = $1 AND sku = 'RICE-5KG'", [A]),
      aSubmittedPo: await one("SELECT po_id AS id FROM public.purchase_orders WHERE org_id = $1 AND po_no = 'PO-0002'", [A]),
    };
  });
}

// What the owner (who sees everything) says company A should see.
async function ownCounts(): Promise<Record<string, number>> {
  return asOwner(async (db) => {
    const own: Record<string, number> = {};
    for (const table of TABLES) {
      own[table] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [A])).rows[0]!.n;
    }
    return own;
  });
}

// One attempt that must be refused, inside a savepoint that undoes it whether or not it got through.
// Only a refusal BY ROW-LEVEL SECURITY counts: any other error (a unique key, a missing grant) would hide a broken
// policy, so it is reported too.
async function mustBeRefused(db: Client, label: string, sql: string, params: unknown[], problems: string[]): Promise<void> {
  await db.query("SAVEPOINT forged");
  try {
    await db.query(sql, params);
    problems.push(`${label}: wrote a row for another company`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/row-level security/.test(message)) problems.push(`${label}: refused for another reason (${(error as { code?: string }).code ?? "?"})`);
  }
  await db.query("ROLLBACK TO SAVEPOINT forged");
}

// One change to another company's rows that must reach none of them.
async function mustChangeNothing(db: Client, label: string, sql: string, params: unknown[], problems: string[]): Promise<void> {
  await db.query("SAVEPOINT forged");
  try {
    const { rowCount } = await db.query(sql, params);
    if (rowCount !== 0) problems.push(`${label}: changed ${rowCount} row(s) of another company`);
  } catch (error) {
    problems.push(`${label}: failed (${(error as { code?: string }).code ?? "?"}) instead of changing nothing`);
  }
  await db.query("ROLLBACK TO SAVEPOINT forged");
}

// The matrix. Returns the problems it found; an empty list means A is sealed off.
async function dataMatrix(open: Open): Promise<string[]> {
  const own = await ownCounts();
  const id = await ids();
  return open(async (db) => {
    const problems: string[] = [];
    for (const table of TABLES) {
      const seen = (
        await db.query<{ mine: number; others: number }>(
          `SELECT count(*) FILTER (WHERE org_id = $1)::int AS mine, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`,
          [A],
        )
      ).rows[0]!;
      if (seen.mine !== own[table]) problems.push(`${table}: sees ${seen.mine} of its own ${own[table]} rows`);
      if (seen.others > 0) problems.push(`${table}: sees ${seen.others} rows of other companies`);
    }

    // Writing a row for B, in every table stockroom_app may INSERT into.
    await mustBeRefused(db, "public.suppliers", "INSERT INTO public.suppliers (org_id, name) VALUES ($1, 'Forged Supplier')", [B], problems);
    await mustBeRefused(db, "public.products", "INSERT INTO public.products (org_id, sku, name, unit_cost) VALUES ($1, 'FORGED-1', 'Forged', 1)", [B], problems);
    await mustBeRefused(
      db,
      "public.stock_movements",
      "INSERT INTO public.stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ($1, $2, 1000, 'receipt', 'forger')",
      [B, id.bProduct],
      problems,
    );
    await mustBeRefused(
      db,
      "public.purchase_orders",
      "INSERT INTO public.purchase_orders (org_id, po_no, supplier_id, status, created_by) VALUES ($1, 'PO-9999', $2, 'submitted', 'forger')",
      [B, id.bSupplier],
      problems,
    );
    await mustBeRefused(
      db,
      "public.purchase_order_lines",
      "INSERT INTO public.purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 49, $3, 1, 1)",
      [B, id.bPo, id.bProduct],
      problems,
    );
    await mustBeRefused(db, "public.company_settings", "INSERT INTO public.company_settings (org_id, currency, updated_by) VALUES ($1, 'XXX', 'forger')", [B], problems);
    await mustBeRefused(
      db,
      "public.audit_log",
      "INSERT INTO public.audit_log (org_id, actor_kind, actor, tool, outcome, request_id) VALUES ($1, 'person', 'forger', 'remove_member', 'ok', 'forged')",
      [B],
      problems,
    );
    await mustBeRefused(db, "public.company_plan", "INSERT INTO public.company_plan (org_id, plan, status) VALUES ($1, 'team', 'active')", [B], problems);
    await mustBeRefused(
      db,
      "public.checkout_sessions",
      "INSERT INTO public.checkout_sessions (session_id, org_id, plan, created_by) VALUES ('cs_forged_matrix', $1, 'team', 'forger')",
      [B],
      problems,
    );
    await mustBeRefused(
      db,
      "public.billing_events",
      "INSERT INTO public.billing_events (event_id, org_id, type, created, outcome) VALUES ('evt_forgedmatrix', $1, 'forged', 0, 'applied')",
      [B],
      problems,
    );

    // Changing B's rows, in every column stockroom_app may UPDATE: the policies hide them, so nothing changes.
    await mustChangeNothing(db, "public.products (update)", "UPDATE public.products SET active = false, unit_cost = 0 WHERE org_id = $1", [B], problems);
    await mustChangeNothing(
      db,
      "public.purchase_orders (update)",
      "UPDATE public.purchase_orders SET status = 'cancelled', cancelled_by = 'forger', cancelled_at = now() WHERE org_id = $1",
      [B],
      problems,
    );
    await mustChangeNothing(db, "public.company_settings (update)", "UPDATE public.company_settings SET currency = 'XXX' WHERE org_id = $1", [B], problems);
    await mustChangeNothing(db, "public.company_plan (update)", "UPDATE public.company_plan SET plan = 'team' WHERE org_id = $1", [B], problems);
    await mustChangeNothing(db, "public.checkout_sessions (update)", "UPDATE public.checkout_sessions SET completed_at = now() WHERE org_id = $1", [B], problems);
    return problems;
  });
}

// ---------- The query check ----------

// A fixed query with company A's parameters. compare "count": the query returns a value made at run time (a new
// row's random ID, now()), so only the number of rows it touched is compared.
interface FixedQuery {
  name: string;
  sql: string;
  params: unknown[];
  compare?: "rows" | "count";
}

function fixedQueries(id: Ids): FixedQuery[] {
  const I = inventory;
  return [
    // show_stock and the dashboard's reorder list, with B's own words as filters.
    { name: "show_stock", sql: I.STOCK_SQL, params: [A, null, null, null, 200] },
    { name: "show_stock.search_b_sku", sql: I.STOCK_SQL, params: [A, OTHER.sku, null, null, 200] },
    { name: "show_stock.b_category", sql: I.STOCK_SQL, params: [A, null, "Secret Category", null, 200] },
    { name: "list_suppliers", sql: I.SUPPLIERS_SQL, params: [A, 200] },
    { name: "find_supplier.b_name", sql: I.FIND_SUPPLIER_SQL, params: [A, OTHER.supplier] },
    { name: "add_supplier", sql: I.ADD_SUPPLIER_SQL, params: [A, "Matrix Supplier", null, null, null, null, null] },
    // The same name as B's supplier: unique per company, so A may have one too.
    { name: "add_supplier.b_name", sql: I.ADD_SUPPLIER_SQL, params: [A, OTHER.supplier, null, null, null, null, null] },
    { name: "find_product.b_sku", sql: I.FIND_PRODUCT_SQL, params: [A, OTHER.sku] },
    { name: "add_product", sql: I.ADD_PRODUCT_SQL, params: [A, "MATRIX-1", "Matrix product", null, null, 1, null, null, null], compare: "count" },
    { name: "add_product.b_sku", sql: I.ADD_PRODUCT_SQL, params: [A, OTHER.sku, "Matrix product", null, null, 1, null, null, null], compare: "count" },
    { name: "add_movement", sql: I.ADD_MOVEMENT_SQL, params: [A, id.aProduct, 1, "receipt", null, null, "matrix"], compare: "count" },
    { name: "update_product.b_sku", sql: I.UPDATE_PRODUCT_SQL, params: [A, OTHER.sku, 1, null, null, false, null, false] },
    { name: "update_product.own", sql: I.UPDATE_PRODUCT_SQL, params: [A, "RICE-5KG", 1, null, null, false, null, null] },
    { name: "product_lock", sql: I.PRODUCT_LOCK_SQL, params: [A, id.aProduct] },
    { name: "list_stock_movements", sql: I.MOVEMENTS_SQL, params: [A, null, 200] },
    { name: "list_stock_movements.b_sku", sql: I.MOVEMENTS_SQL, params: [A, OTHER.sku, 200] },
    { name: "open_reorder_form.suggestions", sql: I.REORDER_SQL, params: [A, 200] },
    { name: "open_reorder_form.products", sql: I.FORM_PRODUCTS_SQL, params: [A, 200] },
    { name: "open_reorder_form.suppliers", sql: I.FORM_SUPPLIERS_SQL, params: [A, 200] },
    { name: "po_lock", sql: I.PO_LOCK_SQL, params: [A] },
    { name: "next_po_no", sql: I.NEXT_PO_SQL, params: [A] },
    { name: "add_po", sql: I.ADD_PO_SQL, params: [A, "PO-9999", id.aSupplier, "submitted", null, "matrix"], compare: "count" },
    { name: "add_po_line", sql: I.ADD_PO_LINE_SQL, params: [A, id.aSubmittedPo, 9, id.aProduct, 1, 1], compare: "count" },
    // PO-0001 exists in both companies: A's is a received rice order, B's a submitted secret one.
    { name: "get_purchase_order.PO-0001", sql: I.PO_SQL, params: [A, "PO-0001"] },
    { name: "get_purchase_order.lines.PO-0001", sql: I.PO_LINES_SQL, params: [A, "po-0001"] },
    { name: "list_purchase_orders", sql: I.LIST_POS_SQL, params: [A, null, 200] },
    { name: "list_purchase_orders.submitted", sql: I.LIST_POS_SQL, params: [A, "submitted", 200] },
    { name: "approve.PO-0001", sql: I.APPROVE_PO_SQL, params: [A, "PO-0001", "matrix"] },
    { name: "approve.PO-0002", sql: I.APPROVE_PO_SQL, params: [A, "PO-0002", "matrix"] },
    { name: "receive.PO-0003", sql: I.RECEIVE_PO_SQL, params: [A, "PO-0003", "matrix"] },
    { name: "cancel.PO-0001", sql: I.CANCEL_PO_SQL, params: [A, "PO-0001", "matrix"] },
    // B's order's ID with A's company: a query without its own filter would copy B's lines into stock.
    { name: "receipt_movements.b_po", sql: I.RECEIPT_MOVEMENTS_SQL, params: [A, id.bPo, "PO-0001", "matrix"] },
    { name: "dashboard.kpis", sql: I.KPIS_SQL, params: [A] },
    { name: "dashboard.daily", sql: I.DAILY_SQL, params: [A, 90] },
    { name: "dashboard.top_sellers", sql: I.TOP_SELLERS_SQL, params: [A, 90] },
    // src/settings.ts, src/audit.ts and src/billing/store.ts: each names the company itself too.
    { name: "get_company_settings", sql: GET_SETTINGS_SQL, params: [A] },
    { name: "update_company_settings", sql: UPSERT_SETTINGS_SQL, params: [A, "USD", null, "matrix"], compare: "count" },
    { name: "audit.insert", sql: AUDIT_INSERT_SQL, params: [A, "person", "matrix", null, "show_stock", "ok", "matrix-request"], compare: "count" },
    { name: "audit.recent", sql: AUDIT_RECENT_SQL, params: [A, 1000] },
    { name: "get_my_plan.plan", sql: PLAN_SQL, params: [A] },
    { name: "stripe_webhook.last_event", sql: LAST_EVENT_SQL, params: [A] },
    { name: "stripe_webhook.checkout_plan", sql: CHECKOUT_PLAN_SQL, params: [A, "cs_test_matrix"] },
  ];
}

// Runs every query, each in its own savepoint that is rolled back, so the writes change nothing and every query
// starts from the same rows. Answers are JSON text, or the error's code.
async function runAll(db: Client, queries: FixedQuery[]): Promise<string[]> {
  const answers: string[] = [];
  for (const query of queries) {
    await db.query("SAVEPOINT q");
    try {
      const result = await db.query(query.sql, query.params);
      answers.push(JSON.stringify(query.compare === "count" ? { rowCount: result.rowCount } : { rows: result.rows, rowCount: result.rowCount }));
    } catch (error) {
      answers.push(`error ${(error as { code?: string }).code ?? "?"}`);
    }
    await db.query("ROLLBACK TO SAVEPOINT q");
  }
  return answers;
}

class RollBack {
  constructor(readonly answers: string[]) {}
}

// The query check. Returns the queries whose answer changes when the policies are bypassed (those depend on
// row-level security alone to stay inside company A), and any query that failed as stockroom_app.
async function queryCheck(queries: FixedQuery[]): Promise<string[]> {
  // All the guarded runs share one forTenant transaction, rolled back at the end: forTenant commits on success, so
  // the work throws to undo it.
  let guarded: string[] = [];
  try {
    await forTenant(
      DATABASE_URL,
      { orgId: A },
      async (db) => {
        throw new RollBack(await runAll(db, queries));
      },
      { readOnly: false },
    );
  } catch (error) {
    if (!(error instanceof RollBack)) throw error;
    guarded = error.answers;
  }
  const unguarded = await asOwner(async (owner) => {
    const bypasses = (await owner.query<{ b: boolean }>("SELECT rolbypassrls OR rolsuper AS b FROM pg_roles WHERE rolname = current_user")).rows[0]!.b;
    // Without a role that skips the policies, this check would prove nothing.
    if (!bypasses) throw new Error("The query check needs an owner role with BYPASSRLS.");
    await owner.query("BEGIN");
    try {
      return await runAll(owner, queries);
    } finally {
      await owner.query("ROLLBACK");
    }
  });
  const found: string[] = [];
  for (const [index, query] of queries.entries()) {
    if (guarded[index]!.startsWith("error")) found.push(`${query.name}: ${guarded[index]}`);
    else if (guarded[index] !== unguarded[index]) found.push(query.name);
  }
  return found;
}

describe("the data matrix (every table, as one company)", () => {
  it("finds no problem: all of A's rows, none of B's, no writing for B and no changing B's rows", async () => {
    expect(await dataMatrix(throughForTenant)).toEqual([]);
  });

  it("is meaningful: the owner sees rows of more than one company in every inventory table", async () => {
    const tables = ["public.suppliers", "public.products", "public.stock_movements", "public.purchase_orders", "public.purchase_order_lines", "public.company_settings"];
    const counts = await asOwner(async (db) => {
      const seen: Record<string, number> = {};
      for (const table of tables) seen[table] = (await db.query<{ n: number }>(`SELECT count(DISTINCT org_id)::int AS n FROM ${table}`)).rows[0]!.n;
      return seen;
    });
    // company_settings: only B has saved settings (A uses the defaults), so one company is enough there.
    for (const table of tables) expect(counts[table], table).toBeGreaterThanOrEqual(table === "public.company_settings" ? 1 : 2);
  });

  it("catches planted bug 1: a policy whose WITH CHECK is true", { timeout: 120_000 }, async () => {
    await asOwner((db) => db.query("ALTER POLICY company_rows ON public.suppliers WITH CHECK (true)"));
    try {
      expect(await dataMatrix(throughForTenant)).toContain("public.suppliers: wrote a row for another company");
    } finally {
      await asOwner((db) => db.query("ALTER POLICY company_rows ON public.suppliers WITH CHECK (org_id = current_setting('app.tenant_id', true))"));
    }
    expect(await dataMatrix(throughForTenant)).toEqual([]);
  });

  it("catches planted bug 2: a query outside forTenant (no company set sees nothing)", { timeout: 120_000 }, async () => {
    const withoutForTenant: Open = async (work) => {
      const db = await connect(DATABASE_URL);
      try {
        await db.query("BEGIN");
        try {
          return await work(db);
        } finally {
          await db.query("ROLLBACK");
        }
      } finally {
        await db.end();
      }
    };
    const own = await ownCounts();
    const problems = await dataMatrix(withoutForTenant);
    expect(own["public.products"]).toBeGreaterThan(0);
    expect(problems).toContain(`public.products: sees 0 of its own ${own["public.products"]} rows`);
    expect(problems).toContain(`public.purchase_orders: sees 0 of its own ${own["public.purchase_orders"]} rows`);
    // It fails closed: nothing of another company's leaks and nothing is written; it just sees nothing.
    expect(problems.filter((problem) => problem.includes("of other companies") || problem.includes("wrote") || problem.includes("changed"))).toEqual([]);
  });

  it("misses planted bug 3 (a query with no org_id filter), so the query check is needed", async () => {
    const forgotOrgId: FixedQuery = {
      name: "planted.products_and_suppliers_without_org_id",
      sql: `SELECT p.sku, s.name AS supplier
            FROM public.products p JOIN public.suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
            ORDER BY p.sku, s.name`,
      params: [],
    };
    // Through forTenant, row-level security still hides B: the answer looks right...
    const rows = await forTenant(DATABASE_URL, { orgId: A }, async (db) => (await db.query<{ sku: string; supplier: string }>(forgotOrgId.sql)).rows, { readOnly: true });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.sku)).not.toContain(OTHER.sku);
    expect(rows.map((row) => row.supplier)).not.toContain(OTHER.supplier);
    expect(await dataMatrix(throughForTenant)).toEqual([]);
    // ...but the query check runs it without the policies and sees the leak.
    expect(await queryCheck([forgotOrgId])).toEqual(["planted.products_and_suppliers_without_org_id"]);
  });
});

describe("the query check (every fixed query filters by org_id itself)", () => {
  // Every exported *_SQL constant of src/inventory.ts: the list below must cover them all, so a query added later
  // cannot skip the check.
  const inventorySql = Object.entries(inventory).filter(([name, value]) => name.endsWith("_SQL") && typeof value === "string") as [string, string][];

  it("covers every fixed query in src/inventory.ts", async () => {
    expect(inventorySql.length).toBeGreaterThan(20);
    const covered = new Set(fixedQueries(await ids()).map((query) => query.sql));
    expect(inventorySql.filter(([, sql]) => !covered.has(sql)).map(([name]) => name)).toEqual([]);
  });

  it("each one names the company in its own text: org_id = $1, $1 as the new row's org_id or the lock's key", () => {
    const unscoped: string[] = [];
    for (const [name, sql] of inventorySql) {
      const text = sql.replace(/\s+/g, " ");
      const filters = /\borg_id = \$1\b/.test(text);
      const inserts = /^ ?INSERT INTO public\.\w+ \(org_id,/.test(text) && (/VALUES \(\$1,/.test(text) || /WHERE l\.org_id = \$1\b/.test(text));
      const locks = /pg_advisory_xact_lock\(hashtextextended\('[a-z]+:' \|\| \$1/.test(text);
      if (!filters && !inserts && !locks) unscoped.push(name);
      // Every table a query names comes with its own mention of org_id (a filter, a join on org_id, or the new
      // row's org_id), so a join can never wander into another company's rows.
      const tables = (text.match(/\bpublic\.\w+/g) ?? []).length;
      const orgIds = (text.match(/\borg_id\b/g) ?? []).length;
      if (orgIds < tables) unscoped.push(`${name} (${tables} tables, ${orgIds} org_id)`);
    }
    expect(unscoped).toEqual([]);
  });

  it("gives the same answers with and without row-level security, aimed at B's SKU, supplier and PO-0001", { timeout: 120_000 }, async () => {
    const queries = fixedQueries(await ids());
    expect(await queryCheck(queries)).toEqual([]);
  });

  it("would see B's rows without the filter: B's PO-0001 and SKU are really there for the owner", async () => {
    // So the aimed queries above prove something: dropping their org_id filter would change the owner's answer.
    const rows = await asOwner(async (db) => ({
      po: (await db.query("SELECT org_id FROM public.purchase_orders WHERE po_no = 'PO-0001' ORDER BY org_id")).rows,
      sku: (await db.query("SELECT org_id FROM public.products WHERE sku = $1", [OTHER.sku])).rows,
    }));
    expect(rows.po).toEqual(expect.arrayContaining([{ org_id: A }, { org_id: B }]));
    expect(rows.sku).toEqual([{ org_id: B }]);
  });
});

describe("every read tool, as company A, shows nothing of company B", () => {
  // A manager: the strongest position to read from (list_company_members is managers only).
  const demo = as(callerOf(A, "admin"));

  // About fifteen tool calls, each with its own connections to Neon.
  it("in the text and in the structured answer", { timeout: 180_000 }, async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["show_stock", {}],
      ["show_stock", { limit: 200 }],
      ["show_stock", { status: "low" }],
      ["list_suppliers", {}],
      ["list_stock_movements", { limit: 200 }],
      ["open_reorder_form", {}],
      ["get_purchase_order", { po_no: "PO-0001" }],
      ["get_purchase_order", { po_no: "PO-0002" }],
      ["get_purchase_order", { po_no: "PO-0003" }],
      ["list_purchase_orders", { limit: 200 }],
      ["show_inventory_dashboard", { days: 90 }],
      ["get_company_settings", {}],
      ["get_my_plan", {}],
      ["list_my_companies", {}],
      ["list_company_members", {}],
    ];
    const failures: string[] = [];
    for (const [name, args] of calls) {
      const result = await demo.tool(name, args);
      // Each call must really answer: an error would prove nothing.
      if (result.isError) failures.push(`${name} ${JSON.stringify(args)} failed: ${textOf(result)}`);
      const everything = JSON.stringify(result);
      for (const secret of OTHER_SECRETS) if (everything.includes(secret)) failures.push(`${name} ${JSON.stringify(args)} showed "${secret}"`);
    }
    expect(failures).toEqual([]);
  });

  it("A's PO-0001 is A's own received rice order, never B's submitted one", async () => {
    const card = await demo.ok<{ purchase_order: { supplier: string; status: string; lines: { sku: string }[]; note: string | null } }>("get_purchase_order", { po_no: "PO-0001" });
    expect(card.purchase_order).toMatchObject({ supplier: "Karachi Rice Traders", status: "received", note: null });
    expect(card.purchase_order.lines.map((line) => line.sku)).toEqual(["RICE-5KG"]);
  });
});

describe("what row-level security does not cover (lesson 19.10)", () => {
  it("stockroom_app can run no SECURITY DEFINER function of ours", async () => {
    const found = await asOwner(async (db) =>
      (
        await db.query<{ fn: string }>(
          `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
        )
      ).rows,
    );
    expect(found).toEqual([]);
  });

  it("stockroom_app can read no view that skips the policies, and no materialized view", async () => {
    const found = await asOwner(async (db) =>
      (
        await db.query<{ view: string }>(
          `SELECT c.oid::regclass::text AS view FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('v', 'm')
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
             AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions), false))`,
        )
      ).rows,
    );
    expect(found).toEqual([]);
  });

  it("forces the company policy on every table with an org_id, and nobody may TRUNCATE them", async () => {
    // The owner is checked too, except where it is a superuser (the CI container's postgres): a superuser keeps
    // every right whatever is revoked, while Neon's owner (neondb_owner) is not one, so there the check holds.
    const tables = await asOwner(async (db) =>
      (
        await db.query<{ t: string; enabled: boolean; forced: boolean; truncate: boolean }>(
          `SELECT c.oid::regclass::text AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                  has_table_privilege('stockroom_app', c.oid, 'TRUNCATE')
                    OR (NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AND has_table_privilege(current_user, c.oid, 'TRUNCATE')) AS truncate
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
           ORDER BY 1`,
        )
      ).rows,
    );
    // Tables outside the public schema show with their schema; public ones as public.x or x, depending on search_path.
    expect(tables.map((table) => (table.t.includes(".") ? table.t : `public.${table.t}`)).sort()).toEqual(TABLES);
    for (const table of tables) expect(table, table.t).toMatchObject({ enabled: true, forced: true, truncate: false });
  });

  it("every one has the company policy for every command, and any other policy only reads", async () => {
    const policies = await asOwner(async (db) =>
      (
        await db.query<{ table: string; name: string; cmd: string; qual: string | null; check: string | null }>(
          `SELECT schemaname || '.' || tablename AS table, policyname AS name, cmd, qual, with_check AS check
           FROM pg_policies WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`,
        )
      ).rows,
    );
    for (const table of TABLES) {
      const own = policies.filter((policy) => policy.table === table);
      const company = own.find((policy) => policy.name === "company_rows");
      expect(company, table).toMatchObject({ cmd: "ALL" });
      expect(company!.qual, table).toMatch(/org_id = current_setting\('app\.tenant_id'(::text)?, true\)/);
      expect(company!.check, table).toMatch(/org_id = current_setting\('app\.tenant_id'(::text)?, true\)/);
      // The billing lookups (db/migrations/0005_billing.sql) may only read one row; nothing else may write.
      for (const other of own.filter((policy) => policy.name !== "company_rows")) expect(other.cmd, `${table} ${other.name}`).toBe("SELECT");
    }
  });
});
