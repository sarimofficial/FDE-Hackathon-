// Proving the data stays apart (book lessons 19.10 and 19.12).
//
// 1. The DATA MATRIX acts as one company (A = demo) through forTenant and
//    stockroom_app, exactly as a tool does, against EVERY table with an org_id:
//    it must see all of A's rows, none of anyone else's, and be refused when it
//    tries to write a row for another company (B).
// 2. The QUERY CHECK runs every fixed query of the tools twice for company A: once
//    as stockroom_app under row-level security, and once as the owner, who bypasses
//    it. If a query filters by org_id itself, both answers match. If it forgot,
//    the owner's answer includes other companies' rows.
// 3. Three PLANTED BUGS show what each check catches. Each is planted in this run's
//    own test database and removed again (test files run one at a time):
//    - a policy whose WITH CHECK is true: the matrix catches it;
//    - a query run outside forTenant: the matrix catches it (it sees nothing);
//    - a tool query with no org_id filter: the matrix CANNOT catch it, because
//      row-level security still hides B's rows; the query check does.
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { createServer } from "../src/server";
import { contextFor, testServices } from "./context";
import { forTenant } from "../src/tenant";
import {
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  FORM_CUSTOMERS_SQL,
  FORM_PRODUCTS_SQL,
  LIST_ORDERS_SQL,
  NEXT_ORDER_NO_SQL,
  SUMMARY_TOTAL_SQL,
} from "../src/orders";
import { COMPARISONS, describeSchema, QUESTIONS } from "../src/sales";
import { DASHBOARD_KPIS_SQL } from "../src/dashboard";
import { GET_SETTINGS_SQL } from "../src/settings";
import { CHECKOUT_PLAN_SQL, LAST_EVENT_SQL, PLAN_SQL } from "../src/billing/store";
import { GET_PLAYBOOK_SQL } from "../src/playbook";
import { FIND_EVENT_SQL, HEAD_SQL, MONTH_TOTAL_SQL, MONTHLY_TARGET_SQL, POLL_SQL, RECENT_SQL, UNPUBLISHED_SQL } from "../src/events/outbox";
import { OTHER_EVENT_ID } from "./fixtures";
import { FAILURE_GROUPS_SQL, FIND_IMPORT_SQL, RECORDED_ROWS_SQL } from "../src/imports/imports";
import { FIND_CUSTOMERS_SQL, FIND_PRODUCTS_SQL as FIND_PRODUCTS_BULK_SQL } from "../src/imports/write-batch";
import { COUNT_ACTIVE_SQL, FIND_REPORT_SQL } from "../src/reports/store";
import { PAGE_SQL, PAGE_TALLIES_SQL, SNAPSHOT_SQL } from "../src/reports/report";
import {
  OTHER_IMPORT_ID,
  OTHER_IMPORT_PERSON,
  OTHER_IMPORT_REASON,
  OTHER_REPORT_CUSTOMER,
  OTHER_REPORT_ID,
  OTHER_REPORT_PERSON,
  OTHER_REPORT_PRODUCT,
} from "./fixtures";
import { toVectorLiteral } from "../src/embeddings";
import {
  FIND_PRODUCTS_SQL as SEARCH_PRODUCTS_SQL,
  POLICY_MODELS_SQL,
  POLICY_SEARCH_SQL,
  PRODUCT_MODELS_SQL,
} from "../src/policies";
import { TEST_MODEL, testEmbed } from "../src/retrieval/lexicon";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";

const APP_URL = inject("testDatabaseUrl"); // stockroom_app: NOBYPASSRLS
const OWNER_URL = inject("testOwnerUrl"); // neondb_owner: BYPASSRLS on Neon
const A = "demo";
const B = "test-other-company";

// Every table with an org_id, so every table a policy must cover.
const TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.company_settings",
  "public.company_playbook",
  "public.policy_documents",
  "public.policy_passages",
  "public.imports",
  "public.import_rows",
  "public.sales_reports",
  "public.events",
  "public.audit_log",
  "public.company_plan", // step 20: billing (db/migrations/0017_billing.sql)
  "public.checkout_sessions",
  "public.billing_events",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
];

async function connect(url: string): Promise<Client> {
  const client = new Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

async function asOwner<T>(work: (db: Client) => Promise<T>): Promise<T> {
  const db = await connect(OWNER_URL);
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

// How the matrix reaches the database as company A: a function that runs work on a
// connection. The real one is forTenant; the planted bug below swaps in another.
type Open = <T>(work: (db: Client) => Promise<T>) => Promise<T>;
const throughForTenant: Open = (work) => forTenant(APP_URL, { orgId: A }, work, { readOnly: false });

// What the owner (who sees everything) says company A should see, and one of B's
// customers to point a forged order at.
async function truth() {
  return asOwner(async (db) => {
    const own: Record<string, number> = {};
    for (const table of TABLES) {
      own[table] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [A])).rows[0]!.n;
    }
    const customerOfB = (await db.query<{ id: number }>("SELECT customer_id AS id FROM public.customers WHERE org_id = $1", [B])).rows[0]!.id;
    return { own, customerOfB };
  });
}

// The matrix. Returns the problems it found; an empty list means A is sealed off.
async function dataMatrix(open: Open): Promise<string[]> {
  const { own, customerOfB } = await truth();
  return open(async (db) => {
    const problems: string[] = [];
    for (const table of TABLES) {
      // stockroom_app cannot read the 1NF/2NF working tables at all (least privilege):
      // nothing to leak there. The policy on them is checked further down.
      const readable = (await db.query<{ ok: boolean }>("SELECT has_table_privilege(current_user, $1, 'SELECT') AS ok", [table])).rows[0]!.ok;
      if (!readable) continue;
      const seen = (await db.query<{ mine: number; others: number }>(
        `SELECT count(*) FILTER (WHERE org_id = $1)::int AS mine, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`,
        [A],
      )).rows[0]!;
      if (seen.mine !== own[table]) problems.push(`${table}: sees ${seen.mine} of its own ${own[table]} rows`);
      if (seen.others > 0) problems.push(`${table}: sees ${seen.others} rows of other companies`);
    }
    // Writing for another company must be refused. stockroom_app may only INSERT into
    // orders and order_items, so those are where a policy's WITH CHECK matters.
    // A savepoint undoes the attempt whether or not it got through.
    await db.query("SAVEPOINT forged");
    try {
      await db.query(
        "INSERT INTO public.orders (org_id, order_no, order_date, customer_id) VALUES ($1, 'FORGED-1', DATE '2026-12-01', $2)",
        [B, customerOfB],
      );
      problems.push("public.orders: wrote an order for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged");
    // The same for another company's settings row (update_company_settings writes it).
    await db.query("SAVEPOINT forged_settings");
    try {
      await db.query("INSERT INTO public.company_settings (org_id, currency, updated_by) VALUES ($1, 'XXX', 'forger')", [B]);
      problems.push("public.company_settings: wrote settings for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_settings");
    // And another company's playbook (update_company_playbook writes it).
    await db.query("SAVEPOINT forged_playbook");
    try {
      await db.query("INSERT INTO public.company_playbook (org_id, product_terms, updated_by) VALUES ($1, 'forged', 'forger')", [B]);
      problems.push("public.company_playbook: wrote a playbook for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_playbook");
    // And another company's policy document (add_policy_document writes these).
    await db.query("SAVEPOINT forged_policy");
    try {
      await db.query("INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, 'forged', 'Forged policy')", [B]);
      problems.push("public.policy_documents: wrote a policy for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_policy");
    // And another company's import (bulk_import_orders and the queue consumer write these).
    await db.query("SAVEPOINT forged_import");
    try {
      await db.query("INSERT INTO public.imports (org_id, import_id, created_by, total_rows, batches) VALUES ($1, gen_random_uuid(), 'forger', 1, 1)", [B]);
      problems.push("public.imports: wrote an import for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_import");
    // And another company's sales report (start_sales_report and the Workflow write these).
    await db.query("SAVEPOINT forged_report");
    try {
      await db.query("INSERT INTO public.sales_reports (org_id, report_id, created_by, year) VALUES ($1, gen_random_uuid(), 'forger', 2026)", [B]);
      problems.push("public.sales_reports: wrote a report for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_report");
    // And another company's event (create_order writes these into the outbox).
    await db.query("SAVEPOINT forged_event");
    try {
      await db.query("INSERT INTO public.events (org_id, seq, name, dedup_key, data, envelope) VALUES ($1, 999, 'order.created', 'forged', '{}'::jsonb, '{}'::jsonb)", [B]);
      problems.push("public.events: wrote an event for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_event");
    // Step 16: and another company's audit log (every tool call writes one row).
    await db.query("SAVEPOINT forged_audit");
    try {
      await db.query(
        "INSERT INTO public.audit_log (org_id, actor_kind, actor, tool, outcome, request_id) VALUES ($1, 'person', 'forger', 'remove_member', 'ok', 'forged')",
        [B],
      );
      problems.push("public.audit_log: wrote an audit row for another company");
    } catch {
      // Refused, as it should be.
    }
    await db.query("ROLLBACK TO SAVEPOINT forged_audit");
    return problems;
  });
}

// Every fixed SELECT the tools run, with company A's parameters.
const FIXED_QUERIES: { name: string; sql: string; params: unknown[] }[] = [
  ...Object.entries(QUESTIONS).map(([name, q]) => ({
    name: `answer_business_question.${name}`,
    sql: q.sql,
    params: q.usesLimit ? [A, null, null, 20] : [A, null, null],
  })),
  ...Object.entries(COMPARISONS).flatMap(([name, c]) => [
    { name: `compare_designs.${name}.flat`, sql: c.flatSql, params: [A] },
    { name: `compare_designs.${name}.normalized`, sql: c.normalizedSql, params: [A] },
  ]),
  { name: "list_orders", sql: LIST_ORDERS_SQL, params: [A, null, null, null, null, null, null, 1000] },
  { name: "get_sales_summary.total", sql: SUMMARY_TOTAL_SQL, params: [A, null, null] },
  // Step 19: show_dashboard's headline numbers, over a period wide enough to include every order of B.
  { name: "show_dashboard.kpis", sql: DASHBOARD_KPIS_SQL, params: [A, "2000-01-01", "2100-12-31"] },
  { name: "create_order.find_customer", sql: FIND_CUSTOMER_SQL, params: [A, "secret@other.example"] },
  { name: "create_order.find_products", sql: FIND_PRODUCTS_SQL, params: [A, ["secret product", "basmati rice 5kg"]] },
  { name: "create_order.next_order_no", sql: NEXT_ORDER_NO_SQL, params: [A] },
  { name: "open_order_form.customers", sql: FORM_CUSTOMERS_SQL, params: [A, 1000] },
  { name: "open_order_form.products", sql: FORM_PRODUCTS_SQL, params: [A, 1000] },
  { name: "get_company_settings", sql: GET_SETTINGS_SQL, params: [A] },
  // Step 15: the events outbox (poll, list_recent_events, the queue consumer, the sweep and the threshold check).
  { name: "events.recent", sql: RECENT_SQL, params: [A, null, 1000] },
  { name: "events.poll", sql: POLL_SQL, params: [A, "order.created", 0, null, 1000] },
  { name: "events.head", sql: HEAD_SQL, params: [A] },
  { name: "events.find", sql: FIND_EVENT_SQL, params: [A, OTHER_EVENT_ID] },
  { name: "events.unpublished", sql: UNPUBLISHED_SQL, params: [A, 0, 1000] },
  { name: "events.monthly_target", sql: MONTHLY_TARGET_SQL, params: [A] },
  { name: "events.month_total", sql: MONTH_TOTAL_SQL, params: [A, "2026-11-15"] },
  // Step 12: the import queries. B has a planted import (test/global-setup.ts), and these ask for it
  // by its own ID, so a query without its own org_id filter would return it.
  { name: "get_import_status.find", sql: FIND_IMPORT_SQL, params: [A, OTHER_IMPORT_PERSON, null] },
  { name: "get_import_status.failures", sql: FAILURE_GROUPS_SQL, params: [A, OTHER_IMPORT_ID] },
  { name: "import_consumer.recorded_rows", sql: RECORDED_ROWS_SQL, params: [A, OTHER_IMPORT_ID, [2, 3]] },
  { name: "import_consumer.find_customers", sql: FIND_CUSTOMERS_SQL, params: [A, ["secret@other.example", "ali@karachifoods.example"]] },
  { name: "import_consumer.find_products", sql: FIND_PRODUCTS_BULK_SQL, params: [A, ["secret product", "basmati rice 5kg"]] },
  { name: "get_company_playbook", sql: GET_PLAYBOOK_SQL, params: [A] },
  // Step 13: the sales-report queries. B has a planted report (test/global-setup.ts), asked for here by
  // its own ID and person, and the Workflow's page queries get a wide range of order IDs that includes
  // B's orders, so a query without its own org_id filter would return them. (The locking SELECT ...
  // FOR UPDATE cannot run in this read-only check; the Workflow tests cover it.)
  { name: "get_report_status.find_by_id", sql: FIND_REPORT_SQL, params: [A, OTHER_REPORT_ID, OTHER_REPORT_PERSON] },
  { name: "get_report_status.find_latest", sql: FIND_REPORT_SQL, params: [A, null, OTHER_REPORT_PERSON] },
  { name: "start_sales_report.count_active", sql: COUNT_ACTIVE_SQL, params: [A] },
  { name: "sales_report.snapshot", sql: SNAPSHOT_SQL, params: [A, 2025, 2026] },
  { name: "sales_report.page", sql: PAGE_SQL, params: [A, 2025, 2026, 0, 100000, 1000] },
  { name: "sales_report.page_tallies", sql: PAGE_TALLIES_SQL, params: [A, Array.from({ length: 1000 }, (_, index) => index + 1)] },
  // Search by meaning: the other company's secret rule is the best match for this
  // question, so a search without its own org_id filter would return it.
  { name: "search_sales_policy.models", sql: POLICY_MODELS_SQL, params: [A] },
  {
    name: "search_sales_policy.search",
    sql: POLICY_SEARCH_SQL,
    params: [A, toVectorLiteral(testEmbed("What is the maximum discount for a new customer?")), TEST_MODEL, 3],
  },
  { name: "find_products.models", sql: PRODUCT_MODELS_SQL, params: [A] },
  {
    name: "find_products.search",
    sql: SEARCH_PRODUCTS_SQL,
    params: [A, toVectorLiteral(testEmbed("premium chai tea leaves and flour for rotis")), TEST_MODEL, 5],
  },
  // Step 20: the billing reads (src/billing/store.ts). Each names the company itself, like every query above.
  { name: "get_my_plan.plan", sql: PLAN_SQL, params: [A] },
  { name: "stripe_webhook.last_event", sql: LAST_EVENT_SQL, params: [A] },
  { name: "stripe_webhook.checkout_plan", sql: CHECKOUT_PLAN_SQL, params: [A, "cs_test_matrix"] },
];

// The query check. Returns the queries whose answer changes when the policies are
// bypassed: those depend on row-level security alone to stay inside company A.
async function queryCheck(queries: { name: string; sql: string; params: unknown[] }[]): Promise<string[]> {
  const leaky: string[] = [];
  const owner = await connect(OWNER_URL);
  try {
    const bypasses = (await owner.query<{ b: boolean }>("SELECT rolbypassrls AS b FROM pg_roles WHERE rolname = current_user")).rows[0]!.b;
    // Without a role that skips the policies, this check would prove nothing.
    if (!bypasses) throw new Error("The query check needs an owner role with BYPASSRLS.");
    // All the guarded runs share one forTenant transaction: one connection, not one each.
    const guarded = await forTenant(
      APP_URL,
      { orgId: A },
      async (db) => {
        const answers: unknown[][] = [];
        for (const query of queries) answers.push((await db.query(query.sql, query.params)).rows);
        return answers;
      },
      { readOnly: true },
    );
    for (const [index, query] of queries.entries()) {
      const unguarded = (await owner.query(query.sql, query.params)).rows;
      if (JSON.stringify(unguarded) !== JSON.stringify(guarded[index])) leaky.push(query.name);
    }
  } finally {
    await owner.end();
  }
  return leaky;
}

describe("the data matrix (every table, as one company)", () => {
  it("finds no problem: all of A's rows, none of B's, and no writing for B", async () => {
    expect(await dataMatrix(throughForTenant)).toEqual([]);
  });

  it("catches planted bug 1: a policy whose WITH CHECK is true", { timeout: 120_000 }, async () => {
    await asOwner((db) => db.query("ALTER POLICY company_rows ON public.orders WITH CHECK (true)"));
    try {
      expect(await dataMatrix(throughForTenant)).toContain("public.orders: wrote an order for another company");
    } finally {
      await asOwner((db) =>
        db.query("ALTER POLICY company_rows ON public.orders WITH CHECK (org_id = current_setting('app.tenant_id', true))"),
      );
    }
    expect(await dataMatrix(throughForTenant)).toEqual([]);
  });

  it("catches planted bug 2: a query outside forTenant (no company set sees nothing)", { timeout: 120_000 }, async () => {
    const withoutForTenant: Open = async (work) => {
      const db = await connect(APP_URL);
      try {
        await db.query("BEGIN");
        const result = await work(db);
        await db.query("ROLLBACK");
        return result;
      } finally {
        await db.end();
      }
    };
    const problems = await dataMatrix(withoutForTenant);
    expect(problems).toContain("public.orders: sees 0 of its own 141 rows");
    // It fails closed: nothing of another company's leaks, it just sees nothing.
    expect(problems.some((problem) => problem.includes("of other companies"))).toBe(false);
  });

  it("misses planted bug 3 (a query with no org_id filter), so the query check is needed", async () => {
    const forgotOrgId = {
      name: "planted.best_customers_without_org_id",
      sql: `SELECT cu.name AS customer, count(*)::int AS orders
            FROM public.orders o JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
            GROUP BY cu.name ORDER BY cu.name`,
      params: [],
    };
    // Through forTenant, row-level security still hides B: the answer looks right...
    const rows = await forTenant(APP_URL, { orgId: A }, async (db) => (await db.query(forgotOrgId.sql)).rows, { readOnly: true });
    expect(rows.map((row) => row.customer)).not.toContain("Other Co Secret Customer");
    expect(await dataMatrix(throughForTenant)).toEqual([]);
    // ...but the query check runs it without the policies and sees the leak.
    expect(await queryCheck([forgotOrgId])).toEqual(["planted.best_customers_without_org_id"]);
  });
});

describe("the query check (every fixed query filters by org_id itself)", () => {
  it(`passes for all ${FIXED_QUERIES.length} fixed queries`, async () => {
    expect(await queryCheck(FIXED_QUERIES)).toEqual([]);
  });

  it("passes for describe_schema's row counts", async () => {
    const unguarded = await asOwner((db) => describeSchema(db, A));
    const guarded = await forTenant(APP_URL, { orgId: A }, (db) => describeSchema(db, A), { readOnly: true });
    expect(guarded).toEqual(unguarded);
  });
});

describe("every tool, as company A, shows nothing of other companies", () => {
  const handler = createMcpHandler(() => createServer(env.DB, APP_URL, contextFor({ userId: "matrix", orgId: A, role: "member" }), testServices()), {
    route: "/mcp",
  });
  async function call(name: string, args: Record<string, unknown>): Promise<string> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    return response.text();
  }
  // Names that exist only in the other two test companies.
  const OTHERS = [
    "Other Co Secret Customer", "Secret Product", "Secret Category", "Gwadar", "OTHER-1", "Writer Buyer", "Widget", "JPY", "777777",
    "99 percent", "secret-terms",
    // The other company's playbook (test/global-setup.ts).
    "4242424", "Other Co secret terms", "Other Co secret sign-off", "net 90 days",
    // The other company's import and its failed row (step 12).
    OTHER_IMPORT_ID, OTHER_IMPORT_REASON,
    // The other company's sales report (step 13).
    OTHER_REPORT_ID, OTHER_REPORT_PRODUCT, OTHER_REPORT_CUSTOMER,
  ];

  // About twenty tool calls, each with its own connection to Neon.
  it("in every read tool and every question", { timeout: 120_000 }, async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["describe_schema", {}],
      ...Object.keys(QUESTIONS).map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
      ...Object.keys(COMPARISONS).map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
      ["list_orders", { limit: 50 }],
      ["get_sales_summary", { group_by: "customer", limit: 20 }],
      ["get_sales_summary", { group_by: "product", limit: 20 }],
      ["get_company_settings", {}],
      ["get_company_playbook", {}],
      ["get_import_status", {}],
      ["get_import_status", { import_id: OTHER_IMPORT_ID }],
      ["get_report_status", {}],
      ["get_report_status", { report_id: OTHER_REPORT_ID }],
      ["search_sales_policy", { question: "What is the maximum discount for a new customer?" }],
      ["find_products", { description: "premium chai tea leaves and flour for rotis", limit: 5 }],
      ["get_my_plan", {}], // step 20
    ];
    for (const [name, args] of calls) {
      const text = await call(name, args);
      for (const other of OTHERS) expect(text, `${name} ${JSON.stringify(args)}`).not.toContain(other);
    }
  });
});

describe("what row-level security does not cover (lesson 19.10)", () => {
  it("stockroom_app can run no SECURITY DEFINER function of ours", async () => {
    const found = await asOwner(async (db) =>
      (
        await db.query<{ fn: string }>(
          `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.prosecdef AND n.nspname IN ('public', 'staging')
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
           WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')
             AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
             AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions), false))`,
        )
      ).rows,
    );
    expect(found).toEqual([]);
  });

  it("forces the policy on every table with an org_id, and nobody may TRUNCATE them", async () => {
    // The owner is checked too, except where it is a superuser (the CI container's postgres): a superuser keeps
    // every right whatever is revoked, while Neon's owner (neondb_owner) is not one, so there the check holds.
    const tables = await asOwner(async (db) =>
      (
        await db.query<{ t: string; enabled: boolean; forced: boolean; policies: number; truncate: boolean }>(
          `SELECT c.oid::regclass::text AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                  (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
                  has_table_privilege('stockroom_app', c.oid, 'TRUNCATE')
                    OR (NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AND has_table_privilege(current_user, c.oid, 'TRUNCATE')) AS truncate
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
             AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
           ORDER BY 1`,
        )
      ).rows,
    );
    // Tables outside the public schema show with their schema; public ones as public.x or x, depending on search_path.
    expect(tables.map((table) => (table.t.includes(".") ? table.t : `public.${table.t}`)).sort()).toEqual([...TABLES].sort());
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
      // Step 20: the two Stripe lookups (db/migrations/0017_billing.sql) may only read one row; nothing else may write.
      for (const other of own.filter((policy) => policy.name !== "company_rows")) expect(other.cmd, `${table} ${other.name}`).toBe("SELECT");
    }
  });
});
