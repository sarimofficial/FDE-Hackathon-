// Step 13: the year-end sales report as a Cloudflare Workflow.
//
// Three layers, each tested where it can be tested honestly:
//  1. The pure parts (src/reports/report.ts): merging the pages' tallies, building and summarizing the
//     report, checking the Workflow's params and the approval event.
//  2. The Workflow's BODY (runSalesReport) on a real Postgres and the test D1, driven by a small step
//     runner that behaves like the engine for what the body depends on: it runs each step, retries a
//     failing one as many times as the step's settings allow (never a NonRetryableError), and hands
//     waitForEvent whatever the test wants. It can also run EVERY step twice, which is what the engine
//     does after a crash that loses a step's result, so these tests prove the steps are idempotent.
//     Tenant isolation and authority at run time are proved here: they are rules of the steps.
//  3. The tools (start_sales_report, get_report_status, approve_report) through the real MCP handler,
//     with a recording stand-in for the Workflow binding (test/context.ts recordingWorkflow), and the
//     real engine (introspectWorkflowInstance) for the plumbing: creating a run, hibernating on
//     waitForEvent, resuming when an event arrives, and the timeout path.
import { env } from "cloudflare:workers";
import { introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { todayInPakistan } from "../src/dates";
import type { Role } from "../src/identity";
import {
  APPROVAL_EVENT,
  ApprovalEvent,
  buildReport,
  CONFIRMATION_EVENT,
  ConfirmationEvent,
  MAX_ACTIVE_REPORTS,
  mergeTallies,
  PAGE_ORDERS,
  REPORT_WORKFLOW_BINDING,
  REPORT_WORKFLOW_NAME,
  ReportParams,
  summarizeReport,
  type Tally,
} from "../src/reports/report";
import { cancelReport, reserveReport } from "../src/reports/store";
import { EXPIRED_REASON, GENERIC_FAILURE, runSalesReport, STARTER_GONE_REASON } from "../src/reports/workflow";
import { createServer } from "../src/server";
import { salesDatabaseFor } from "../src/tenancy/router";
import { forTenant } from "../src/tenant";
import { confirmedCall, contextFor, recordingWorkflow, testServices } from "./context";

// Every test makes its own company (seeded through the owner connection) and runs real queries against
// Neon over several connections, which can take a while from a laptop.
vi.setConfig({ testTimeout: 180_000 });

const SHARED_URL = inject("testDatabaseUrl");
const SHARED_OWNER_URL = inject("testOwnerUrl");
const ENTERPRISE_URL = inject("testEnterpriseUrl");
const ENTERPRISE_OWNER_URL = inject("testEnterpriseOwnerUrl");
const ENVIRONMENTS = inject("wranglerEnvironments");

// What the Worker's two Hyperdrive bindings point at in this test run.
const BINDINGS = {
  HYPERDRIVE: { connectionString: SHARED_URL },
  HYPERDRIVE_ENTERPRISE: { connectionString: ENTERPRISE_URL },
};
const DEPS = { db: env.DB, bindings: BINDINGS };
const NOW = () => new Date().toISOString();

// ---------- companies and people, in the test D1 and the test Postgres ----------

interface Person {
  userId: string;
  email: string;
}
async function person(label: string): Promise<Person> {
  const userId = crypto.randomUUID();
  const email = `${label}-${userId.slice(0, 8)}@reports.example`;
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, label, email, NOW(), NOW())
    .run();
  return { userId, email };
}
async function join(who: Person, orgId: string, role: string): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, who.userId, role, NOW())
    .run();
}
const leave = (who: Person, orgId: string) =>
  env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(who.userId, orgId).run();
const setRole = (who: Person, orgId: string, role: string) =>
  env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, who.userId, orgId).run();

async function owner<T>(url: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
const ownerRows = <T>(url: string, sql: string, params: unknown[] = []) => owner(url, async (db) => (await db.query(sql, params)).rows as T[]);

interface Company {
  orgId: string;
  admin: Person; // an admin: may approve
  starter: Person; // a plain member: starts the reports
  dedicated: boolean;
}

// A fresh company with two customers and three products (Widget 100, Gadget 250.50, Bolt 12.25), and
// `orders` orders spread over 2026, each with a Widget line and a Gadget line (quantity 1 to 5). Two more
// orders sit just OUTSIDE the year (31 December 2025 and 1 January 2027, a Bolt each), so a report for 2026
// that included them would be wrong. Each test makes its own company, so no two share counts or numbers.
async function newCompany({ dedicated = false, orders = 30 }: { dedicated?: boolean; orders?: number } = {}): Promise<Company> {
  const orgId = `rep-${crypto.randomUUID().slice(0, 12)}`;
  // Step 20: background work is a paid feature, and the run re-checks the plan in the shared database: Pro here.
  await owner(SHARED_OWNER_URL, (db) => db.query("INSERT INTO company_plan (org_id, plan, status) VALUES ($1, 'pro', 'active')", [orgId]));
  await owner(dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL, async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Hardware')", [orgId]);
    await db.query(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Buyer One', $2, 'Quetta'), ($1, 'Buyer Two', $3, 'Multan')",
      [orgId, `one@${orgId}.example`, `two@${orgId}.example`],
    );
    await db.query(
      `INSERT INTO products (org_id, name, category_id, list_price)
       SELECT $1, p.name, c.category_id, p.price FROM categories c,
         (VALUES ('Widget', 100.00), ('Gadget', 250.50), ('Bolt', 12.25)) AS p(name, price)
       WHERE c.org_id = $1`,
      [orgId],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_no, order_date, customer_id)
       SELECT $1, 'R-' || g, DATE '2026-01-01' + ((g * 7) % 365),
              (SELECT customer_id FROM customers WHERE org_id = $1 AND name = CASE WHEN g % 2 = 0 THEN 'Buyer One' ELSE 'Buyer Two' END)
       FROM generate_series(1, $2::int) AS g`,
      [orgId, orders],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_no, order_date, customer_id)
       SELECT $1, v.no, v.day::date, c.customer_id
       FROM (VALUES ('B-2025', '2025-12-31'), ('B-2027', '2027-01-01')) AS v(no, day), customers c
       WHERE c.org_id = $1 AND c.name = 'Buyer One'`,
      [orgId],
    );
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT o.org_id, o.order_id, p.product_id,
              CASE WHEN o.order_no LIKE 'R-%' THEN (substring(o.order_no FROM 3)::int % 5) + 1 ELSE 1 END, p.list_price
       FROM orders o JOIN products p ON p.org_id = o.org_id
       WHERE o.org_id = $1 AND ((o.order_no LIKE 'R-%' AND p.name IN ('Widget', 'Gadget')) OR (o.order_no LIKE 'B-%' AND p.name = 'Bolt'))`,
      [orgId],
    );
    await db.query("COMMIT");
  });
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(orgId, `Reports ${orgId}`, orgId, NOW())
    .run();
  if (dedicated) {
    await env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", NOW())
      .run();
  }
  const admin = await person("report-admin");
  const starter = await person("report-starter");
  await join(admin, orgId, "admin");
  await join(starter, orgId, "member");
  return { orgId, admin, starter, dedicated };
}

const databaseOf = (company: Company) => (company.dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL);
const connectionOf = (company: Company) => (company.dedicated ? ENTERPRISE_URL : SHARED_URL);

interface ReportRow {
  status: string;
  stage: string;
  pages_read: number;
  orders_read: number;
  report: { year: number; totals: { orders: number; revenue: number; average_order_value: number }; by_month: { month: string; orders: number; revenue: number }[]; top_products: { product: string; units: number; revenue: number }[]; top_customers: { customer: string; orders: number; revenue: number }[] } | null;
  approved_by: string | null;
  published_at: Date | null;
  stopped_reason: string | null;
  finished_at: Date | null;
}
const reportRow = async (company: Company, reportId: string) =>
  (
    await ownerRows<ReportRow>(
      databaseOf(company),
      `SELECT status, stage, pages_read, orders_read, report, approved_by, published_at, stopped_reason, finished_at
       FROM sales_reports WHERE org_id = $1 AND report_id = $2`,
      [company.orgId, reportId],
    )
  )[0];

// What the year really holds, worked out by the owner with a DIFFERENT formula than the report's own
// (extract() instead of a date range, no paging, no tallies), so a mistake in the report cannot hide
// behind the same mistake in the check.
async function truth(company: Company, year: number) {
  const url = databaseOf(company);
  const inYear = "o.org_id = $1 AND extract(year FROM o.order_date) = $2";
  const lines = "FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id";
  const totals = (
    await ownerRows<{ orders: number; revenue: number }>(
      url,
      `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue ${lines} WHERE ${inYear}`,
      [company.orgId, year],
    )
  )[0]!;
  const months = await ownerRows<{ m: number; orders: number; revenue: number }>(
    url,
    `SELECT extract(month FROM o.order_date)::int AS m, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price)::float8 AS revenue
     ${lines} WHERE ${inYear} GROUP BY 1 ORDER BY 1`,
    [company.orgId, year],
  );
  const products = await ownerRows<{ product: string; units: number; revenue: number }>(
    url,
    `SELECT p.name AS product, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price)::float8 AS revenue
     ${lines} JOIN products p ON p.org_id = o.org_id AND p.product_id = i.product_id WHERE ${inYear}
     GROUP BY p.name ORDER BY revenue DESC, p.name`,
    [company.orgId, year],
  );
  const customers = await ownerRows<{ customer: string; orders: number; revenue: number }>(
    url,
    `SELECT cu.name AS customer, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price)::float8 AS revenue
     ${lines} JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id WHERE ${inYear}
     GROUP BY cu.name ORDER BY revenue DESC, cu.name`,
    [company.orgId, year],
  );
  return { totals, months, products, customers };
}

// The report must say exactly what truth() says.
async function expectReportToMatchTheData(company: Company, row: ReportRow, year: number) {
  const real = await truth(company, year);
  const report = row.report!;
  expect(report.year).toBe(year);
  expect(report.totals.orders).toBe(real.totals.orders);
  expect(report.totals.revenue).toBeCloseTo(real.totals.revenue, 2);
  expect(report.by_month).toHaveLength(12);
  for (const [index, month] of report.by_month.entries()) {
    const wanted = real.months.find((m) => m.m === index + 1);
    expect(month.month).toBe(`${year}-${String(index + 1).padStart(2, "0")}`);
    expect(month.orders).toBe(wanted?.orders ?? 0);
    expect(month.revenue).toBeCloseTo(wanted?.revenue ?? 0, 2);
  }
  expect(report.top_products.map((p) => p.product)).toEqual(real.products.map((p) => p.product));
  expect(report.top_products.map((p) => p.units)).toEqual(real.products.map((p) => p.units));
  expect(report.top_customers.map((c) => c.customer)).toEqual(real.customers.map((c) => c.customer));
  expect(report.top_customers.map((c) => c.orders)).toEqual(real.customers.map((c) => c.orders));
}

// ---------- starting a run, and a step runner that stands in for the engine ----------

// A report recorded in Neon, the way start_sales_report records it, as that person.
async function record(company: Company, who: Person = company.starter, year = 2026, years = 1): Promise<string> {
  const reportId = crypto.randomUUID();
  const reserved = await forTenant(
    connectionOf(company),
    { orgId: company.orgId },
    (pg) => reserveReport(pg, company.orgId, reportId, who.userId, year, years),
    { readOnly: false },
  );
  expect(reserved).toBe(true);
  return reportId;
}

const approvalBy = (orgId: string, who: Person) => ({ approver: { orgId, userId: who.userId, requestId: crypto.randomUUID() } });

interface StepOptions {
  // What waitForEvent gets: "timeout" (nobody approved), or a function that returns the event's payload.
  // The function runs while the run is "waiting", so a test can change the world before the run resumes.
  approval?: "timeout" | (() => Promise<unknown> | unknown);
  // The same for the large report's question (step 14): "wait-for-confirmation".
  confirmation?: "timeout" | (() => Promise<unknown> | unknown);
  failOnce?: string[]; // the first attempt of these steps throws an ordinary error (a transient failure)
  failAlways?: string[]; // every attempt of these steps throws
  runTwice?: boolean; // run every step's callback a second time and require the same result
  before?: Record<string, () => Promise<unknown>>; // step 16: change the world right before this step's first attempt
}

// Behaves like the engine for what the Workflow body relies on. A step that throws is retried up to the
// number of retries in its settings (the engine would also wait between tries; there is nothing to wait
// for here), unless it throws a NonRetryableError, which stops at once.
class TestStep {
  names: string[] = [];
  attempts: Record<string, number> = {};
  constructor(private options: StepOptions = {}) {}

  async do<T>(name: string, a: unknown, b?: unknown): Promise<T> {
    const config = (typeof a === "function" ? {} : a) as { retries?: { limit: number } };
    const callback = (typeof a === "function" ? a : b) as () => Promise<T>;
    this.names.push(name);
    const hook = this.options.before?.[name];
    if (hook) {
      delete this.options.before![name];
      await hook();
    }
    const retries = config.retries?.limit ?? 5;
    let result: T;
    for (let attempt = 1; ; attempt++) {
      this.attempts[name] = attempt;
      try {
        if (this.options.failAlways?.includes(name)) throw new Error("injected permanent failure");
        if (attempt === 1 && this.options.failOnce?.includes(name)) throw new Error("injected transient failure");
        result = await callback();
        break;
      } catch (error) {
        const stopsRetries = error instanceof NonRetryableError || (error as Error).name === "ReportError" || (error as Error).name === "WrongRunError";
        if (stopsRetries || attempt > retries) throw error;
      }
    }
    // The engine can run a step again after a crash that lost its result: the second run must change nothing.
    if (this.options.runTwice) expect(await callback(), `step "${name}" run a second time`).toEqual(result);
    return result;
  }

  async waitForEvent(name: string, options: { type: string; timeout?: string }) {
    this.names.push(name);
    const confirming = name === "wait-for-confirmation";
    expect(options.type).toBe(confirming ? CONFIRMATION_EVENT : APPROVAL_EVENT);
    const approval = confirming ? this.options.confirmation : this.options.approval;
    if (approval === undefined || approval === "timeout") throw new Error("timed out waiting for the event");
    return { type: options.type, payload: await approval(), timestamp: new Date() };
  }
}

function paramsFor(company: Company, reportId: string, who: Person, year: number, orgId = company.orgId, years = 1): ReportParams {
  return { kind: "sales-report", envelope: { orgId, userId: who.userId, requestId: crypto.randomUUID() }, report_id: reportId, year, years };
}

async function run(params: ReportParams, step: TestStep) {
  const event = { payload: params, timestamp: new Date(), instanceId: params.report_id } as WorkflowEvent<ReportParams>;
  return runSalesReport(event, step as unknown as WorkflowStep, DEPS);
}

// ---------- 1. the pure parts ----------

const tally = (kind: Tally["kind"], key: string, name: string, orders: number, units: number, revenue: number): Tally => ({ kind, key, name, orders, units, revenue });

describe("the report's pure parts", () => {
  it("merging pages adds the tallies of the same month, product and customer, and keeps different ones apart", () => {
    const into = new Map<string, Tally>();
    mergeTallies(into, [tally("month", "2026-01", "2026-01", 2, 5, 300), tally("product", "7", "Widget", 2, 5, 300), tally("customer", "1", "Buyer One", 2, 5, 300)]);
    mergeTallies(into, [tally("month", "2026-01", "2026-01", 1, 2, 100), tally("product", "7", "Widget", 1, 2, 100), tally("product", "8", "Gadget", 1, 1, 250.5)]);
    expect([...into.values()].map((t) => [t.kind, t.key, t.orders, t.units, t.revenue])).toEqual([
      ["month", "2026-01", 3, 7, 400],
      ["product", "7", 3, 7, 400],
      ["customer", "1", 2, 5, 300],
      ["product", "8", 1, 1, 250.5],
    ]);
    // The merge copies a tally, so changing the total later never changes a saved step result.
    const first = tally("month", "2026-02", "2026-02", 1, 1, 10);
    mergeTallies(into, [first]);
    mergeTallies(into, [first]);
    expect(first.orders).toBe(1);
  });

  it("builds all twelve months (zeros included), the top ten in a fixed order, and totals that add up", () => {
    const tallies = [
      tally("month", "2026-03", "2026-03", 2, 4, 400.1),
      tally("month", "2026-11", "2026-11", 1, 1, 50.25),
      ...Array.from({ length: 12 }, (_, i) => tally("product", String(i), `Product ${String(i).padStart(2, "0")}`, 1, 1, 100 - i)),
      tally("product", "99", "Aaa tie", 1, 1, 95), // same revenue as "Product 05": the name decides
      tally("customer", "1", "Buyer One", 2, 4, 400.1),
      tally("customer", "2", "Buyer Two", 1, 1, 50.25),
    ];
    const report = buildReport(2026, 1, "2026-12-10", tallies);
    expect(report.by_month.map((m) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`));
    expect(report.by_month[2]).toEqual({ month: "2026-03", orders: 2, revenue: 400.1 });
    expect(report.by_month[0]).toEqual({ month: "2026-01", orders: 0, revenue: 0 });
    expect(report.totals).toEqual({ orders: 3, revenue: 450.35, average_order_value: 150.12 });
    expect(report.top_products).toHaveLength(10);
    expect(report.top_products[0]).toEqual({ product: "Product 00", units: 1, revenue: 100 });
    // 95 is both "Product 05" and "Aaa tie": the same revenue, so the name puts "Aaa tie" first. Thirteen
    // products went in and ten come out: the lowest three (Product 09 to 11) are cut.
    expect(report.top_products.map((p) => p.product).slice(4, 8)).toEqual(["Product 04", "Aaa tie", "Product 05", "Product 06"]);
    expect(report.top_products.at(-1)!.product).toBe("Product 08");
    expect(report.top_customers.map((c) => c.customer)).toEqual(["Buyer One", "Buyer Two"]);
    // The same tallies, in any order, give the same report: the build step can be retried safely.
    expect(buildReport(2026, 1, "2026-12-10", [...tallies].reverse())).toEqual(report);
  });

  it("builds an empty year as twelve zero months and no tops", () => {
    const report = buildReport(2024, 1, "2026-12-10", []);
    expect(report.totals).toEqual({ orders: 0, revenue: 0, average_order_value: 0 });
    expect(report.by_month.every((m) => m.orders === 0 && m.revenue === 0)).toBe(true);
    expect(report.top_products).toEqual([]);
    expect(summarizeReport(report)).toBe("2024: there were no orders.");
  });

  it("summarizes the totals, the best month and the top three in one short paragraph", () => {
    const report = buildReport(2026, 1, "2026-12-10", [
      tally("month", "2026-03", "2026-03", 2, 4, 400),
      tally("month", "2026-04", "2026-04", 1, 1, 900),
      tally("product", "1", "Widget", 2, 4, 900),
      tally("product", "2", "Gadget", 1, 1, 400),
      tally("customer", "1", "Buyer One", 3, 5, 1300),
    ]);
    const text = summarizeReport(report);
    expect(text).toContain("2026: 3 orders, revenue 1300, average order 433.33.");
    expect(text).toContain("Best month: 2026-04 (900).");
    // Step 16: names are company data, so they come quoted (src/untrusted.ts).
    expect(text).toContain('Top products: "Widget" (900), "Gadget" (400).');
    expect(text).toContain('Top customers: "Buyer One" (1300).');
  });

  it("checks the Workflow's params: a safe envelope, a real report ID and a sensible year", () => {
    const good = { kind: "sales-report", envelope: { orgId: "acme", userId: "u1", requestId: "r1" }, report_id: crypto.randomUUID(), year: 2026 };
    expect(ReportParams.safeParse(good).success).toBe(true);
    for (const bad of [
      { ...good, kind: "something-else" },
      { ...good, report_id: "not-a-uuid" },
      { ...good, year: 1999 },
      { ...good, year: 2026.5 },
      { ...good, envelope: { ...good.envelope, orgId: "x:org:other-company" } }, // a name that forges another company's prefix
      { ...good, envelope: { ...good.envelope, userId: "" } },
      { ...good, envelope: { orgId: "acme", userId: "u1" } },
    ]) {
      expect(ReportParams.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("checks the approval event: the approver is a verified envelope, and nothing else is accepted", () => {
    expect(ApprovalEvent.safeParse(approvalBy("acme", { userId: "u1", email: "" })).success).toBe(true);
    expect(ApprovalEvent.safeParse({}).success).toBe(false);
    expect(ApprovalEvent.safeParse({ approver: "u1" }).success).toBe(false);
    expect(ApprovalEvent.safeParse({ approver: { orgId: "a:b", userId: "u1", requestId: "r" } }).success).toBe(false);
  });

  it("wrangler.jsonc binds the Workflow under the name and binding the code uses, and the step number is in the name", () => {
    // Step 18: every environment binds the same class under the same binding, with its own Workflow name.
    expect(ENVIRONMENTS.production.workflows).toEqual([{ name: REPORT_WORKFLOW_NAME, binding: REPORT_WORKFLOW_BINDING, class_name: "GenerateSalesReport" }]);
    for (const config of Object.values(ENVIRONMENTS)) {
      expect(config.workflows).toEqual([{ name: expect.stringContaining("step-20"), binding: REPORT_WORKFLOW_BINDING, class_name: "GenerateSalesReport" }]);
    }
    expect(REPORT_WORKFLOW_NAME).toContain("step-20");
    expect(PAGE_ORDERS).toBeGreaterThan(0);
  });
});

// ---------- 2. the Workflow's body, step by step, on a real database ----------

describe("the Workflow body", () => {
  const STEPS_OF_A_PUBLISHED_RUN = ["begin", "read-page-1", "build-report", "save-report", "wait-for-approval", "publish"];

  it("reads the year in pages, builds the report, waits for approval and publishes it; the numbers match the data", async () => {
    const company = await newCompany({ orders: 600 }); // 600 orders = three pages of 250, 250 and 100
    const reportId = await record(company);
    const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin) });
    const result = await run(paramsFor(company, reportId, company.starter, 2026), step);

    expect(result).toEqual({ report_id: reportId, outcome: "published" });
    expect(step.names).toEqual(["begin", "read-page-1", "read-page-2", "read-page-3", "build-report", "save-report", "wait-for-approval", "publish"]);
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("published");
    expect(row.approved_by).toBe(company.admin.userId);
    expect(row.published_at).not.toBeNull();
    expect(row.finished_at).not.toBeNull();
    expect(row.stopped_reason).toBeNull();
    expect(row.pages_read).toBe(3);
    expect(row.orders_read).toBe(600);
    // The two orders just outside the year (31 Dec 2025, 1 Jan 2027) are not in it.
    expect(row.report!.totals.orders).toBe(600);
    await expectReportToMatchTheData(company, row, 2026);
  });

  it("is idempotent: running EVERY step twice (as after a crash that loses a result) gives the same report and the same single publication", async () => {
    const company = await newCompany({ orders: 30 });
    const reportId = await record(company);
    const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin), runTwice: true });
    const result = await run(paramsFor(company, reportId, company.starter, 2026), step);
    expect(result.outcome).toBe("published");
    expect(step.names).toEqual(STEPS_OF_A_PUBLISHED_RUN);
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("published");
    expect(row.report!.totals.orders).toBe(30);
    await expectReportToMatchTheData(company, row, 2026);
    // Nothing was written twice: still one report row for the company.
    expect(await ownerRows(databaseOf(company), "SELECT report_id FROM sales_reports WHERE org_id = $1", [company.orgId])).toHaveLength(1);
  });

  it("retries a step that fails now and then, and still finishes with the right report", async () => {
    const company = await newCompany({ orders: 30 });
    const reportId = await record(company);
    const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin), failOnce: ["read-page-1", "save-report", "publish"] });
    const result = await run(paramsFor(company, reportId, company.starter, 2026), step);
    expect(result.outcome).toBe("published");
    // Each of the three steps ran twice: once failing, once succeeding. The others ran once.
    expect(step.attempts).toMatchObject({ begin: 1, "read-page-1": 2, "build-report": 1, "save-report": 2, publish: 2 });
    await expectReportToMatchTheData(company, (await reportRow(company, reportId))!, 2026);
  });

  it("when a step keeps failing, the run fails and the report row says so (it never stays running)", async () => {
    const company = await newCompany({ orders: 30 });
    const reportId = await record(company);
    const step = new TestStep({ failAlways: ["read-page-1"] });
    await expect(run(paramsFor(company, reportId, company.starter, 2026), step)).rejects.toThrow("injected permanent failure");
    // 1 try and 4 retries, then the failure is recorded (its own step), and the run ends in an error.
    expect(step.attempts["read-page-1"]).toBe(5);
    expect(step.names).toEqual(["begin", "read-page-1", "record-failure"]);
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("failed");
    expect(row.stopped_reason).toBe(GENERIC_FAILURE); // plain words: the error's own text could quote the database
    expect(row.report).toBeNull();
    expect(row.finished_at).not.toBeNull();
    expect(row.published_at).toBeNull();
  });

  it("a year with no orders gives a report of twelve zero months, and it can still be approved and published", async () => {
    const company = await newCompany({ orders: 30 });
    const reportId = await record(company, company.starter, 2024);
    const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin) });
    expect((await run(paramsFor(company, reportId, company.starter, 2024), step)).outcome).toBe("published");
    expect(step.names).toEqual(["begin", "build-report", "save-report", "wait-for-approval", "publish"]); // no pages to read
    const row = (await reportRow(company, reportId))!;
    expect(row.report!.totals).toEqual({ orders: 0, revenue: 0, average_order_value: 0 });
    expect(row.report!.by_month).toHaveLength(12);
  });

  it("runs on a dedicated company's own database, and writes nothing to the shared one", async () => {
    const company = await newCompany({ dedicated: true, orders: 30 });
    const reportId = await record(company);
    const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin) });
    expect((await run(paramsFor(company, reportId, company.starter, 2026), step)).outcome).toBe("published");
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("published");
    await expectReportToMatchTheData(company, row, 2026);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT report_id FROM sales_reports WHERE org_id = $1", [company.orgId])).toEqual([]);
  });

  it("a run replayed after it ended changes nothing: it stops at the first step", async () => {
    const company = await newCompany({ orders: 30 });
    const reportId = await record(company);
    const params = paramsFor(company, reportId, company.starter, 2026);
    await run(params, new TestStep({ approval: () => approvalBy(company.orgId, company.admin) }));
    const before = (await reportRow(company, reportId))!;
    const again = new TestStep({ approval: () => approvalBy(company.orgId, company.admin) });
    expect(await run(params, again)).toEqual({ report_id: reportId, outcome: "published" });
    expect(again.names).toEqual(["begin"]);
    const after = (await reportRow(company, reportId))!;
    expect(after.published_at).toEqual(before.published_at);
    expect(after.report).toEqual(before.report);
  });

  it("expires when nobody approves in time: no report is kept, and the reason says why", async () => {
    const company = await newCompany({ orders: 30 });
    const reportId = await record(company);
    const step = new TestStep({ approval: "timeout" });
    const result = await run(paramsFor(company, reportId, company.starter, 2026), step);
    expect(result).toEqual({ report_id: reportId, outcome: "expired", reason: EXPIRED_REASON });
    expect(step.names.slice(-2)).toEqual(["wait-for-approval", "mark-expired"]);
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("expired");
    expect(row.stopped_reason).toBe(EXPIRED_REASON);
    expect(row.report).toBeNull();
    expect(row.published_at).toBeNull();
  });

  // ----- authority at run time: the step's submission item -----

  describe("authority at run time (the person is checked in D1 right before publishing)", () => {
    // Each test starts a report, lets the run reach the wait, and changes the world WHILE it waits: the
    // approval arrives, and in between the approval and the publication someone loses a right.
    async function approveAfter(change: (company: Company) => Promise<unknown>, who: (company: Company) => Person = (c) => c.admin) {
      const company = await newCompany({ orders: 30 });
      const reportId = await record(company);
      const step = new TestStep({
        approval: async () => {
          await change(company);
          return approvalBy(company.orgId, who(company));
        },
      });
      const result = await run(paramsFor(company, reportId, company.starter, 2026), step);
      return { company, reportId, result, row: (await reportRow(company, reportId))! };
    }

    it("the approver was demoted to a plain member after approving: the report is NOT published", async () => {
      const { result, row } = await approveAfter((c) => setRole(c.admin, c.orgId, "member"));
      expect(result.outcome).toBe("refused");
      expect(result.reason).toContain("no longer a company admin");
      expect(row.status).toBe("refused");
      expect(row.published_at).toBeNull();
      expect(row.approved_by).toBeNull();
      expect(row.report).toBeNull(); // the draft nobody may publish is not kept
      expect(row.stopped_reason).toContain("no longer a company admin");
      expect(row.finished_at).not.toBeNull();
    });

    it("the approver was removed from the company after approving: the report is NOT published", async () => {
      const { result, row } = await approveAfter((c) => leave(c.admin, c.orgId));
      expect(result.outcome).toBe("refused");
      expect(row.status).toBe("refused");
      expect(row.stopped_reason).toContain("no longer a member");
      expect(row.published_at).toBeNull();
    });

    it("the person who started the report was removed from the company: the report is NOT published", async () => {
      const { result, row } = await approveAfter((c) => leave(c.starter, c.orgId));
      expect(result.outcome).toBe("refused");
      expect(row.status).toBe("refused");
      expect(row.stopped_reason).toContain("started this report is no longer a member");
      expect(row.published_at).toBeNull();
    });

    // Step 16: the draft itself is saved for the starter, so they are checked right before it is saved too.
    it("the person who started the report was removed WHILE the run read the orders: no draft is saved", async () => {
      const company = await newCompany({ orders: 30 });
      const reportId = await record(company);
      const step = new TestStep({ before: { "save-report": () => leave(company.starter, company.orgId) } });
      const result = await run(paramsFor(company, reportId, company.starter, 2026), step);
      expect(result.outcome).toBe("cancelled");
      expect(result.reason).toBe(STARTER_GONE_REASON);
      expect(step.names).not.toContain("wait-for-approval");
      const row = (await reportRow(company, reportId))!;
      expect(row.status).toBe("cancelled");
      expect(row.report).toBeNull();
      expect(row.stopped_reason).toBe(STARTER_GONE_REASON);
    });

    it("an admin of ANOTHER company is not an approver here: refused, and nothing is published", async () => {
      const elsewhere = await newCompany({ orders: 1 });
      const { result, row } = await approveAfter(async () => undefined, () => elsewhere.admin);
      expect(result.outcome).toBe("refused");
      expect(row.status).toBe("refused");
      expect(row.published_at).toBeNull();
    });

    it("still publishes when nothing was lost: an owner counts as an admin, and the starter only has to still be a member", async () => {
      const { result, row } = await approveAfter(async (c) => {
        await setRole(c.admin, c.orgId, "owner");
        await setRole(c.starter, c.orgId, "viewer"); // demoted, but still a member
      });
      expect(result.outcome).toBe("published");
      expect(row.status).toBe("published");
      expect(row.published_at).not.toBeNull();
    });
  });

  // ----- tenant isolation: the step's other submission item -----

  describe("tenant isolation (the envelope is checked against the report, and the approval against the company)", () => {
    it("a run whose envelope names another company finds no such report, records nothing and leaves the report alone", async () => {
      const company = await newCompany({ orders: 5 });
      const other = await newCompany({ orders: 5 });
      const reportId = await record(company);
      const step = new TestStep({ approval: () => approvalBy(other.orgId, other.admin) });
      // The report is company's; the run claims it is other's.
      await expect(run(paramsFor(company, reportId, company.starter, 2026, other.orgId), step)).rejects.toThrow("No such report in this company");
      expect(step.names).toEqual(["begin"]); // it stops at once: no record-failure on a report that is not its own
      expect((await reportRow(company, reportId))!.status).toBe("queued");
      expect(await ownerRows(databaseOf(other), "SELECT report_id FROM sales_reports WHERE org_id = $1", [other.orgId])).toEqual([]);
    });

    it("a run whose envelope names someone who did not start the report is refused, and the report is left as it was", async () => {
      const company = await newCompany({ orders: 5 });
      const reportId = await record(company);
      const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin) });
      await expect(run(paramsFor(company, reportId, company.admin, 2026), step)).rejects.toThrow("not started by the person");
      expect(step.names).toEqual(["begin"]);
      const row = (await reportRow(company, reportId))!;
      expect(row.status).toBe("queued");
      expect(row.stopped_reason).toBeNull();
    });

    it("a run with invalid params does nothing at all", async () => {
      const company = await newCompany({ orders: 5 });
      const reportId = await record(company);
      const bad = { ...paramsFor(company, reportId, company.starter, 2026), year: 1850 };
      const step = new TestStep();
      await expect(run(bad, step)).rejects.toThrow("not a valid sales report request");
      expect(step.names).toEqual([]);
      expect((await reportRow(company, reportId))!.status).toBe("queued");
    });

    it("an approval that names another company's admin, or is not an approval at all, is refused", async () => {
      const company = await newCompany({ orders: 5 });
      const other = await newCompany({ orders: 5 });
      for (const payload of [approvalBy(other.orgId, other.admin), { approver: company.admin.userId }, null, "approved"]) {
        const reportId = await record(company);
        const step = new TestStep({ approval: () => payload });
        const result = await run(paramsFor(company, reportId, company.starter, 2026), step);
        expect(result.outcome, JSON.stringify(payload)).toBe("refused");
        const row = (await reportRow(company, reportId))!;
        expect(row.status).toBe("refused");
        expect(row.published_at).toBeNull();
        expect(row.stopped_reason).toContain("did not name an admin of this company");
      }
    });
  });
});

describe("a large report (step 14): the Workflow waits for the person's confirmation", () => {
  const answerBy = (company: Company, who: Person, accepted: boolean) => () => ({
    responder: { orgId: company.orgId, userId: who.userId, requestId: crypto.randomUUID() },
    accepted,
  });
  const large = async (orders = 30) => {
    const company = await newCompany({ orders });
    const reportId = await record(company, company.starter, 2026, 2);
    return { company, reportId, params: paramsFor(company, reportId, company.starter, 2026, company.orgId, 2) };
  };

  it("counts the orders, waits as awaiting_confirmation (nothing read yet), and goes on after the starter says yes", async () => {
    const { company, reportId, params } = await large();
    let seenWhileWaiting: { status: string; pages_read: number; orders_total: number | null } | undefined;
    const step = new TestStep({
      confirmation: async () => {
        const row = (await ownerRows<{ status: string; pages_read: number; orders_total: number | null }>(
          databaseOf(company),
          "SELECT status, pages_read, orders_total FROM sales_reports WHERE org_id = $1 AND report_id = $2",
          [company.orgId, reportId],
        ))[0];
        seenWhileWaiting = row;
        return answerBy(company, company.starter, true)();
      },
      approval: () => approvalBy(company.orgId, company.admin),
    });
    const result = await run(params, step);
    // 2025 and 2026: the 30 orders of 2026 plus B-2025 on 31 December 2025 (B-2027 stays out).
    expect(seenWhileWaiting).toEqual({ status: "awaiting_confirmation", pages_read: 0, orders_total: 31 });
    expect(result).toEqual({ report_id: reportId, outcome: "published" });
    expect(step.names).toContain("wait-for-confirmation");
    expect(step.names.indexOf("wait-for-confirmation")).toBeLessThan(step.names.indexOf("read-page-1"));
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("published");
    expect(row.report!.totals.orders).toBe(31);
  });

  it("a no cancels the report, with the reason, before any order is read", async () => {
    const { company, reportId, params } = await large();
    const step = new TestStep({ confirmation: answerBy(company, company.starter, false) });
    const result = await run(params, step);
    expect(result.outcome).toBe("cancelled");
    expect(step.names).not.toContain("read-page-1");
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("cancelled");
    expect(row.stopped_reason).toContain("declined");
    expect(row.report).toBeNull();
  });

  it("nobody answers in time: expired, with the reason", async () => {
    const { company, reportId, params } = await large();
    const step = new TestStep({ confirmation: "timeout" });
    const result = await run(params, step);
    expect(result.outcome).toBe("expired");
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("expired");
    expect(row.stopped_reason).toBeTruthy();
    expect(step.names).not.toContain("read-page-1");
  });

  // ----- authority at run time: the person is checked in D1 when their answer ARRIVES -----

  it("the starter was REMOVED from the company while the task waited: the task is cancelled with a clear reason, and nothing is read", async () => {
    const { company, reportId, params } = await large();
    const step = new TestStep({
      confirmation: async () => {
        await leave(company.starter, company.orgId); // removed while the run waits
        return answerBy(company, company.starter, true)(); // ... and the answer still arrives
      },
    });
    const result = await run(params, step);
    expect(result.outcome).toBe("cancelled");
    expect(step.names).not.toContain("read-page-1");
    expect(step.names).not.toContain("publish");
    const row = (await reportRow(company, reportId))!;
    expect(row.status).toBe("cancelled");
    expect(row.stopped_reason).toContain("no longer a member");
    expect(row.pages_read).toBe(0);
    expect(row.report).toBeNull();
  });

  it("an answer from someone else (a colleague or another company's person) cancels the report and reads nothing", async () => {
    const other = await newCompany({ orders: 5 });
    for (const make of [
      (company: Company) => answerBy(company, company.admin, true),
      (company: Company) => answerBy(other, other.admin, true),
    ]) {
      const { company, reportId, params } = await large(10);
      const step = new TestStep({ confirmation: make(company) });
      expect((await run(params, step)).outcome).toBe("cancelled");
      const row = (await reportRow(company, reportId))!;
      expect(row.status).toBe("cancelled");
      expect(row.stopped_reason).toContain("did not come from the person who started");
      expect(step.names).not.toContain("read-page-1");
    }
  });

  it("an answer that is not a valid confirmation is refused", async () => {
    for (const payload of [null, "yes", { accepted: true }, { responder: "someone", accepted: true }]) {
      const { company, reportId, params } = await large(5);
      const step = new TestStep({ confirmation: () => payload });
      expect((await run(params, step)).outcome, JSON.stringify(payload)).toBe("cancelled");
      expect((await reportRow(company, reportId))!.status).toBe("cancelled");
    }
  });

  it("a report cancelled while the answer was on its way stays cancelled and reads nothing", async () => {
    const { company, reportId, params } = await large();
    const step = new TestStep({
      confirmation: async () => {
        await forTenant(connectionOf(company), { orgId: company.orgId }, (pg) => cancelReport(pg, company.orgId, reportId, "Cancelled by the test."), { readOnly: false });
        return answerBy(company, company.starter, true)();
      },
    });
    const result = await run(params, step);
    expect(result.outcome).toBe("cancelled");
    expect(step.names).not.toContain("read-page-1");
    expect((await reportRow(company, reportId))!.stopped_reason).toBe("Cancelled by the test.");
  });

  it("is idempotent: every step run twice gives the same published report", async () => {
    const { company, reportId, params } = await large();
    const step = new TestStep({
      runTwice: true,
      confirmation: answerBy(company, company.starter, true),
      approval: () => approvalBy(company.orgId, company.admin),
    });
    expect((await run(params, step)).outcome).toBe("published");
    expect((await reportRow(company, reportId))!.report!.totals.orders).toBe(31); // two years: 30 + B-2025
  });

  it("a single-year report never waits for a confirmation", async () => {
    const company = await newCompany({ orders: 5 });
    const reportId = await record(company);
    const step = new TestStep({ approval: () => approvalBy(company.orgId, company.admin) });
    await run(paramsFor(company, reportId, company.starter, 2026), step);
    expect(step.names).not.toContain("wait-for-confirmation");
  });
});

// ---------- 3. the tools ----------

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

// Connects as one person of a company (the tenant context, as src/index.ts builds it), with a recording
// Workflow, and every call goes through the real MCP handler.
async function connectAs(company: Company, who: Person, role: Role, workflow = recordingWorkflow()) {
  const context = contextFor(
    { userId: who.userId, orgId: company.orgId, role },
    company.dedicated ? { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" } : {},
  );
  const route = salesDatabaseFor(BINDINGS, context);
  if (!route.ok) throw new Error(route.message);
  const handler = createMcpHandler(() => createServer(env.DB, route.connectionString, context, testServices(undefined, workflow.workflow)), { route: "/mcp" });
  // Step 16: approve_report asks the admin to type PUBLISH first (tested in security.test.ts). These tests are about
  // the approval itself, so the helper answers; any other call is returned as it is.
  const tool = (name: string, args: Record<string, unknown> = {}) => confirmedCall((confirmedArgs) => rawTool(name, confirmedArgs), args);
  async function rawTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const body = await response.text();
    const json = body.startsWith("{") ? body : (body.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? body);
    return (JSON.parse(json) as { result: ToolResult }).result;
  }
  return { context, tool, rawTool, ...workflow };
}

const text = (result: ToolResult) => result.content[0]?.text ?? "";

// Puts a report in a state the Workflow would have left it in, through the owner (the Workflow's own
// writes are tested above; here the tools are tested against each state).
async function setState(company: Company, reportId: string, fields: { status: string; stage?: string; report?: unknown; stopped_reason?: string; approved_by?: string }) {
  await ownerRows(
    databaseOf(company),
    `UPDATE sales_reports SET status = $3, stage = $4, report = $5::jsonb, stopped_reason = $6, approved_by = $7,
            published_at = CASE WHEN $3 = 'published' THEN now() END,
            finished_at = CASE WHEN $3 IN ('published', 'refused', 'expired', 'failed') THEN now() END
     WHERE org_id = $1 AND report_id = $2`,
    [company.orgId, reportId, fields.status, fields.stage ?? fields.status, fields.report ? JSON.stringify(fields.report) : null, fields.stopped_reason ?? null, fields.approved_by ?? null],
  );
}

const DRAFT = buildReport(2026, 1, "2026-12-10", [
  tally("month", "2026-03", "2026-03", 2, 4, 400),
  tally("month", "2026-04", "2026-04", 1, 1, 900),
  tally("product", "1", "Widget", 2, 4, 900),
  tally("product", "2", "Gadget", 1, 1, 400),
  tally("customer", "1", "Buyer One", 3, 5, 1300),
]);

describe("start_sales_report", () => {
  it("records the report, starts one run with the report's ID, and puts the VERIFIED tenant envelope in its params", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    // Step 16: arguments that try to name another company or person are not fields of this tool. The strict schema
    // refuses them (they used to be ignored), and nothing starts.
    const forged = await starter.rawTool("start_sales_report", { year: 2026, org_id: "someone-else", userId: "someone-else", envelope: { orgId: "someone-else" } });
    expect(forged?.isError ?? true).toBe(true);
    expect(starter.created).toHaveLength(0);
    expect(await ownerRows(databaseOf(company), "SELECT 1 FROM sales_reports WHERE org_id = $1", [company.orgId])).toHaveLength(0);

    const result = await starter.tool("start_sales_report", { year: 2026 });
    expect(result.isError, text(result)).toBeFalsy();
    const { report_id, year, status } = result.structuredContent as { report_id: string; year: number; status: string };
    expect([year, status]).toEqual([2026, "queued"]);
    expect(text(result)).toContain("NOT ready");

    expect(starter.created).toHaveLength(1);
    expect(starter.created[0]!.id).toBe(report_id); // one report is one run
    expect(ReportParams.parse(starter.created[0]!.params)).toEqual({
      kind: "sales-report",
      envelope: { orgId: company.orgId, userId: company.starter.userId, requestId: starter.context.requestId },
      report_id,
      year: 2026,
      years: 1,
    });
    const row = (await reportRow(company, report_id))!;
    expect(row.status).toBe("queued");
    expect(await ownerRows(databaseOf(company), "SELECT created_by FROM sales_reports WHERE report_id = $1", [report_id])).toEqual([{ created_by: company.starter.userId }]);
  });

  it("defaults to this year, and refuses a year that has not happened, starting nothing", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const thisYear = Number(todayInPakistan().slice(0, 4));
    expect((await starter.tool("start_sales_report", {})).structuredContent!.year).toBe(thisYear);
    expect(starter.created.map((c) => c.params.year)).toEqual([thisYear]);

    const future = await starter.tool("start_sales_report", { year: thisYear + 1 });
    expect(future.isError).toBe(true);
    expect(text(future)).toContain("has not happened yet");
    expect(starter.created).toHaveLength(1);
    expect(await ownerRows(databaseOf(company), "SELECT 1 FROM sales_reports WHERE org_id = $1", [company.orgId])).toHaveLength(1);
  });

  it(`allows ${MAX_ACTIVE_REPORTS} reports going at once per company, and refuses the next, starting nothing`, async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    for (let i = 0; i < MAX_ACTIVE_REPORTS; i++) expect((await starter.tool("start_sales_report", { year: 2026 })).isError).toBeFalsy();
    const sixth = await starter.tool("start_sales_report", { year: 2026 });
    expect(sixth.isError).toBe(true);
    expect(text(sixth)).toContain(`already has ${MAX_ACTIVE_REPORTS} reports going`);
    expect(starter.created).toHaveLength(MAX_ACTIVE_REPORTS);
    expect(await ownerRows(databaseOf(company), "SELECT 1 FROM sales_reports WHERE org_id = $1", [company.orgId])).toHaveLength(MAX_ACTIVE_REPORTS);
    // A finished report no longer counts: the company can start again.
    const first = (await ownerRows<{ report_id: string }>(databaseOf(company), "SELECT report_id FROM sales_reports WHERE org_id = $1 LIMIT 1", [company.orgId]))[0]!;
    await setState(company, first.report_id, { status: "failed", stopped_reason: "test" });
    expect((await starter.tool("start_sales_report", { year: 2026 })).isError).toBeFalsy();
  });

  it("another company's reports do not count against this company's limit", async () => {
    const busy = await newCompany({ orders: 1 });
    const quiet = await newCompany({ orders: 1 });
    const busyStarter = await connectAs(busy, busy.starter, "member");
    for (let i = 0; i < MAX_ACTIVE_REPORTS; i++) await busyStarter.tool("start_sales_report", { year: 2026 });
    expect((await (await connectAs(quiet, quiet.starter, "member")).tool("start_sales_report", { year: 2026 })).isError).toBeFalsy();
  });

  it("when the Workflow cannot be started, the report is marked failed (it does not wait for ever) and the user is told", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member", recordingWorkflow({ failWith: new Error("engine unreachable") }));
    const result = await starter.tool("start_sales_report", { year: 2026 });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("could not be started");
    expect(text(result)).not.toContain("engine unreachable"); // the engine's own message stays in the log
    const [row] = await ownerRows<{ status: string; stopped_reason: string }>(databaseOf(company), "SELECT status, stopped_reason FROM sales_reports WHERE org_id = $1", [company.orgId]);
    expect(row!.status).toBe("failed");
    expect(row!.stopped_reason).toContain("could not be started");
  });
});

describe("get_report_status", () => {
  it("shows the caller's latest report without an ID, and any report of the company with one (an admin sees a member's)", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const admin = await connectAs(company, company.admin, "admin");
    const first = (await starter.tool("start_sales_report", { year: 2025 })).structuredContent!.report_id as string;
    const second = (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;

    expect((await starter.tool("get_report_status", {})).structuredContent).toMatchObject({ report_id: second, year: 2026 });
    expect((await starter.tool("get_report_status", { report_id: first })).structuredContent).toMatchObject({ report_id: first, year: 2025 });
    // The admin has started nothing, so "latest" is nothing for them; the ID shows the member's report.
    const none = await admin.tool("get_report_status", {});
    expect(none.isError).toBe(true);
    expect(text(none)).toContain("You have not started any reports yet");
    expect((await admin.tool("get_report_status", { report_id: second })).structuredContent).toMatchObject({ report_id: second, status: "queued" });
  });

  it("another company's report ID is 'no such report', with the same words as an ID that does not exist, and the engine is never asked", async () => {
    const company = await newCompany({ orders: 5 });
    const other = await newCompany({ orders: 5 });
    const theirs = await connectAs(other, other.starter, "member");
    const theirId = (await theirs.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;
    const mine = await connectAs(company, company.admin, "admin");
    const foreign = await mine.tool("get_report_status", { report_id: theirId });
    const made_up = await mine.tool("get_report_status", { report_id: crypto.randomUUID() });
    expect(foreign.isError).toBe(true);
    expect(text(foreign)).toBe(text(made_up));
    expect(text(foreign)).toContain("None of your company's reports");
    expect(JSON.stringify(foreign)).not.toContain(other.orgId);
    expect(mine.looked).toEqual([]); // never even looked the run up in the engine
    expect(theirs.looked).toEqual([]);
  });

  it("while a report runs it shows the step and the progress, and passes on the engine's own status", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const id = (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;
    await setState(company, id, { status: "running", stage: "reading orders: page 2 of 3" });
    await ownerRows(databaseOf(company), "UPDATE sales_reports SET pages_read = 2, orders_read = 500 WHERE org_id = $1 AND report_id = $2", [company.orgId, id]);
    starter.engineStatus.set(id, "running");
    const result = await starter.tool("get_report_status", { report_id: id });
    expect(result.structuredContent).toMatchObject({ status: "running", finished: false, stage: "reading orders: page 2 of 3", pages_read: 2, orders_read: 500, workflow_status: "running", report: null });
    expect(text(result)).toContain("reading orders: page 2 of 3");
    expect(text(result)).toContain("Check again in a few seconds");
  });

  it("while it waits for approval it shows the DRAFT, says it is not published, and names the tool and the deadline", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const id = (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;
    await setState(company, id, { status: "awaiting_approval", stage: "waiting for an admin to approve it", report: DRAFT });
    starter.engineStatus.set(id, "waiting");
    const result = await starter.tool("get_report_status", { report_id: id });
    expect(result.structuredContent).toMatchObject({ status: "awaiting_approval", finished: false, workflow_status: "waiting" });
    expect((result.structuredContent!.report as { totals: unknown }).totals).toEqual(DRAFT.totals);
    expect(text(result)).toContain("DRAFT, NOT published");
    expect(text(result)).toContain("Best month: 2026-04");
    expect(text(result)).toContain("approve_report");
    expect(text(result)).toContain("3 days");
  });

  it("once published it shows the final report; a refused, expired or failed report shows why and has no report", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string);
    await setState(company, ids[0]!, { status: "published", report: DRAFT, approved_by: company.admin.userId });
    await setState(company, ids[1]!, { status: "refused", stopped_reason: "The approver is no longer a company admin." });
    await setState(company, ids[2]!, { status: "expired", stopped_reason: "No admin approved the report in time." });
    await setState(company, ids[3]!, { status: "failed", stopped_reason: "A step kept failing." });

    const published = await starter.tool("get_report_status", { report_id: ids[0] });
    expect(published.structuredContent).toMatchObject({ status: "published", finished: true });
    expect(text(published)).toContain("It is published.");
    expect(text(published)).toContain('Top products: "Widget" (900), "Gadget" (400).');
    expect(text(published)).not.toContain("DRAFT");

    for (const [index, reason] of [[1, "no longer a company admin"], [2, "in time"], [3, "kept failing"]] as const) {
      const result = await starter.tool("get_report_status", { report_id: ids[index] });
      expect(result.structuredContent).toMatchObject({ finished: true, report: null });
      expect(text(result)).toContain("Not published:");
      expect(text(result)).toContain(reason);
    }
  });

  it("never passes on an engine error's own text, and tells the user when the run is gone but the report is not finished", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const id = (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;
    await setState(company, id, { status: "running", stage: "reading orders: page 1 of 3" });
    starter.engineStatus.set(id, "errored");
    const lost = await starter.tool("get_report_status", { report_id: id });
    expect(lost.structuredContent).toMatchObject({ status: "running", workflow_status: "errored" });
    expect(text(lost)).toContain("The run has stopped without finishing this report");
    expect(Object.keys(lost.structuredContent!)).not.toContain("error");
    // The engine no longer has the run (finished runs are kept for days only): the status is "unknown", not an error.
    const gone = await connectAs(company, company.starter, "member", recordingWorkflow({ missing: true }));
    const unknown = await gone.tool("get_report_status", { report_id: id });
    expect(unknown.isError).toBeFalsy();
    expect(unknown.structuredContent).toMatchObject({ workflow_status: "unknown", status: "running" });
  });

  it("rejects an ID that is not a UUID", async () => {
    const company = await newCompany({ orders: 1 });
    const result = await (await connectAs(company, company.starter, "member")).tool("get_report_status", { report_id: "1; DROP TABLE sales_reports" });
    expect(result.isError).toBe(true);
  });
});

describe("approve_report", () => {
  async function awaiting(company: Company) {
    const starter = await connectAs(company, company.starter, "member");
    const id = (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;
    await setState(company, id, { status: "awaiting_approval", stage: "waiting for an admin to approve it", report: DRAFT });
    return id;
  }

  it("is for admins only: a member is refused (403) and nothing is sent to the run", async () => {
    const company = await newCompany({ orders: 5 });
    const id = await awaiting(company);
    const member = await connectAs(company, company.starter, "member");
    const result = await member.tool("approve_report", { report_id: id });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(member.events).toEqual([]);
    expect(member.looked).toEqual([]);
  });

  // Step 16 (SECURITY.md, risk 2): publishing cannot be undone, so the first call only asks for PUBLISH. Nothing is
  // sent to the run until the admin's typed word comes back with the sealed token; a wrong word sends nothing either.
  it("asks the admin to type PUBLISH first, and sends nothing to the run until they do", async () => {
    const company = await newCompany({ orders: 5 });
    const id = await awaiting(company);
    const admin = await connectAs(company, company.admin, "admin");
    const asked = await admin.rawTool("approve_report", { report_id: id });
    expect(asked.isError).toBe(true);
    expect(asked.structuredContent).toMatchObject({ confirmation: "needed", confirm_word: "PUBLISH", tool: "approve_report" });
    expect(admin.events).toEqual([]);
    const token = asked.structuredContent!.confirmation_token as string;
    const wrong = await admin.rawTool("approve_report", { report_id: id, confirmation_token: token, confirm: "yes" });
    expect(wrong.structuredContent).toMatchObject({ confirmation: "refused", reason: "word" });
    expect(admin.events).toEqual([]);
    const done = await admin.rawTool("approve_report", { report_id: id, confirmation_token: token, confirm: "PUBLISH" });
    expect(done.isError, text(done)).toBeFalsy();
    expect(admin.events).toHaveLength(1);
  });

  it("sends the approval to the report's run, naming the VERIFIED caller as the approver, whatever the arguments say", async () => {
    const company = await newCompany({ orders: 5 });
    const id = await awaiting(company);
    const admin = await connectAs(company, company.admin, "admin");
    // Step 16: input schemas are strict, so a call that names an approver or a company is refused, and nothing is sent.
    const forged = await admin.tool("approve_report", { report_id: id, approver: { orgId: "someone-else", userId: "someone-else" }, org_id: "someone-else" });
    expect(forged.isError).toBe(true);
    expect(admin.events).toEqual([]);
    const result = await admin.tool("approve_report", { report_id: id });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toEqual({ report_id: id, approval_sent: true, status: "awaiting_approval" });
    expect(text(result)).toContain("a few seconds");
    expect(admin.events).toHaveLength(1);
    expect(admin.events[0]).toMatchObject({ id, type: APPROVAL_EVENT });
    expect(ApprovalEvent.parse(admin.events[0]!.payload)).toEqual({
      approver: { orgId: company.orgId, userId: company.admin.userId, requestId: admin.context.requestId },
    });
    // Sending the approval does not publish: the run does, after its own check (tested above).
    expect((await reportRow(company, id))!.status).toBe("awaiting_approval");
  });

  it("refuses another company's report ID with the same words as one that does not exist, and sends nothing", async () => {
    const company = await newCompany({ orders: 5 });
    const other = await newCompany({ orders: 5 });
    const theirId = await awaiting(other);
    const admin = await connectAs(company, company.admin, "admin");
    const foreign = await admin.tool("approve_report", { report_id: theirId });
    const made_up = await admin.tool("approve_report", { report_id: crypto.randomUUID() });
    expect(foreign.isError).toBe(true);
    expect(text(foreign)).toBe(text(made_up));
    expect(admin.events).toEqual([]);
    expect(admin.looked).toEqual([]);
    expect((await reportRow(other, theirId))!.status).toBe("awaiting_approval");
  });

  it("only approves a report that is awaiting approval: one still running is told to wait; one that ended says why", async () => {
    const company = await newCompany({ orders: 5 });
    const starter = await connectAs(company, company.starter, "member");
    const admin = await connectAs(company, company.admin, "admin");
    const [running, refused, expired, failed] = await Promise.all([1, 2, 3, 4].map(async () => (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string));
    await setState(company, running!, { status: "running", stage: "reading orders: page 1 of 2" });
    await setState(company, refused!, { status: "refused", stopped_reason: "The approver is no longer a company admin." });
    await setState(company, expired!, { status: "expired", stopped_reason: "No admin approved the report in time." });
    await setState(company, failed!, { status: "failed", stopped_reason: "A step kept failing." });

    const notReady = await admin.tool("approve_report", { report_id: running });
    expect(notReady.isError).toBe(true);
    expect(text(notReady)).toContain("not ready for approval yet");
    expect(text(notReady)).toContain("get_report_status");
    for (const [id, reason] of [[refused, "no longer a company admin"], [expired, "in time"], [failed, "kept failing"]] as const) {
      const result = await admin.tool("approve_report", { report_id: id });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("cannot be approved");
      expect(text(result)).toContain(reason);
    }
    expect(admin.events).toEqual([]);
  });

  it("approving a report that is already published changes nothing and sends nothing", async () => {
    const company = await newCompany({ orders: 5 });
    const id = await awaiting(company);
    await setState(company, id, { status: "published", report: DRAFT, approved_by: company.admin.userId });
    const admin = await connectAs(company, company.admin, "admin");
    const result = await admin.tool("approve_report", { report_id: id });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ report_id: id, approval_sent: false, status: "published" });
    expect(text(result)).toContain("already published");
    expect(admin.events).toEqual([]);
  });

  it("when the approval cannot be delivered, the user is told and nothing changed", async () => {
    const company = await newCompany({ orders: 5 });
    const id = await awaiting(company);
    const admin = await connectAs(company, company.admin, "admin", recordingWorkflow({ missing: true }));
    const result = await admin.tool("approve_report", { report_id: id });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("could not be delivered");
    expect((await reportRow(company, id))!.status).toBe("awaiting_approval");
  });
});

describe("tool, run and approval together", () => {
  it("a member starts a report, the run builds it, an admin approves, and get_report_status shows it published", async () => {
    const company = await newCompany({ orders: 40 });
    const starter = await connectAs(company, company.starter, "member");
    const admin = await connectAs(company, company.admin, "admin");
    const id = (await starter.tool("start_sales_report", { year: 2026 })).structuredContent!.report_id as string;

    // The engine would start the run with the params the tool created it with.
    const params = starter.created[0]!.params;
    let approvedByAdmin: Promise<ToolResult> | undefined;
    const step = new TestStep({
      approval: async () => {
        // The run is waiting: the draft is visible, and the admin approves it through the tool.
        const draft = await starter.tool("get_report_status", { report_id: id });
        expect(draft.structuredContent).toMatchObject({ status: "awaiting_approval" });
        approvedByAdmin = admin.tool("approve_report", { report_id: id });
        const sent = await approvedByAdmin;
        expect(sent.isError, text(sent)).toBeFalsy();
        // What the engine delivers to waitForEvent is the payload the tool sent.
        return admin.events[0]!.payload;
      },
    });
    const result = await run(params, step);
    expect(result).toEqual({ report_id: id, outcome: "published" });

    const final = await starter.tool("get_report_status", { report_id: id });
    expect(final.structuredContent).toMatchObject({ status: "published", finished: true });
    expect(text(final)).toContain("It is published.");
    await expectReportToMatchTheData(company, (await reportRow(company, id))!, 2026);
  });
});

// ---------- the real engine ----------
// The steps' behaviour is proved above. These tests use Cloudflare's own Workflows engine for what only it
// does: creating a run through the binding, hibernating on waitForEvent, resuming when an event is sent,
// and ending the wait when the timeout passes. The database steps are given their results here (the Worker's
// Hyperdrive bindings point nowhere in tests), so they prove the plumbing, not the SQL.
describe("the Workflows engine", () => {
  // Step 20: save-report returns why the run stopped (a removed starter, an ended plan), or true to go on to the wait.
  // (A mocked result must be truthy: the engine treats null or false as "not mocked" and runs the real step.)
  const MOCKED = { begin: { stop: null, max_order_id: 0, pages: 0 }, "save-report": true, publish: { outcome: "published" }, "mark-expired": true };

  async function startRun() {
    const reportId = crypto.randomUUID();
    const instance = await introspectWorkflowInstance(env[REPORT_WORKFLOW_BINDING], reportId);
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "begin" }, MOCKED.begin);
      await m.mockStepResult({ name: "save-report" }, MOCKED["save-report"]);
      await m.mockStepResult({ name: "publish" }, MOCKED.publish);
      await m.mockStepResult({ name: "mark-expired" }, MOCKED["mark-expired"]);
    });
    return { reportId, instance };
  }
  const params = (reportId: string): ReportParams => ({
    kind: "sales-report",
    envelope: { orgId: "engine-co", userId: "engine-user", requestId: "engine-request" },
    report_id: reportId,
    year: 2026,
  });

  it("waits for the approval event (hibernating), and finishes when approve_report's event arrives", async () => {
    const { reportId, instance } = await startRun();
    try {
      await env[REPORT_WORKFLOW_BINDING].create({ id: reportId, params: params(reportId) });
      // The run goes on to wait for the event once the draft is saved. Events sent before the run
      // reaches the wait are kept by the engine, so there is no race in sending it now.
      await instance.waitForStepResult({ name: "save-report" });
      const run = await env[REPORT_WORKFLOW_BINDING].get(reportId);
      await run.sendEvent({ type: APPROVAL_EVENT, payload: approvalBy("engine-co", { userId: "engine-admin", email: "" }) });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ report_id: reportId, outcome: "published" });
    } finally {
      await instance.dispose();
    }
  }, 60_000);

  it("ends the wait when the timeout passes: the run finishes as expired instead of failing", async () => {
    const { reportId, instance } = await startRun();
    try {
      await instance.modify(async (m) => {
        await m.forceEventTimeout({ name: "wait-for-approval" });
      });
      await env[REPORT_WORKFLOW_BINDING].create({ id: reportId, params: params(reportId) });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ report_id: reportId, outcome: "expired" });
    } finally {
      await instance.dispose();
    }
  }, 60_000);

  it("a run whose params are not a valid request errors at once, without running a step", async () => {
    const reportId = crypto.randomUUID();
    const instance = await introspectWorkflowInstance(env[REPORT_WORKFLOW_BINDING], reportId);
    try {
      await env[REPORT_WORKFLOW_BINDING].create({ id: reportId, params: { ...params(reportId), year: 1850 } });
      await instance.waitForStatus("errored");
    } finally {
      await instance.dispose();
    }
  }, 60_000);
});
