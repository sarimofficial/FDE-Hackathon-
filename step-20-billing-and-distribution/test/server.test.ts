import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { createMetadataFetch, MetadataFetchError } from "../src/cimd-fetch";
import type { Role } from "../src/identity";
import type { TenantContext as Caller } from "../src/tenancy/context";
import { contextFor, testServices } from "./context";
import { createServer } from "../src/server";

const BASE = "http://localhost:8787";
// The per-run Postgres database from test/global-setup.ts, reached as stockroom_app.
const DATABASE_URL = inject("testDatabaseUrl");
// Companies in that database: the demo sales from the migrations, and a second
// company with one secret sale (also defined in test/global-setup.ts).
const DEMO = "demo";
const OTHER_COMPANY = "test-other-company";
const WRITER_COMPANY = "test-writer-company"; // customer and products only, for create_order

type Cell = string | number | boolean | null;
type ToolResult = {
  isError?: boolean;
  // The shape depends on the tool, so the tests read only the fields they check.
  structuredContent?: Record<string, unknown>;
  content: { text: string }[];
};
type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string } };

// ---------- Test people and companies, written straight into the test D1 ----------

async function addCompany(name: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(id, name, `test-${id}`, new Date().toISOString())
    .run();
  return id;
}

async function addPerson(name: string, orgId: string, role: Role): Promise<Caller> {
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)',
  )
    .bind(userId, name, `${userId}@example.com`, now, now)
    .run();
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, now)
    .run();
  return contextFor({ userId, orgId, role });
}

async function newPerson(role: Role = "admin", orgId?: string): Promise<Caller> {
  return addPerson(`Person ${role}`, orgId ?? (await addCompany("Test Company")), role);
}

// A caller of a company in the sales database. src/index.ts would check the
// membership in D1 first; createServer trusts the caller it is given.
const salesCaller = (orgId: string, role: Role = "member"): Caller => contextFor({ userId: `user-of-${orgId}`, orgId, role });

// ---------- Calling the MCP server as one verified caller ----------
// In production src/index.ts verifies the token and builds the caller; here the
// test plays that part, so each test can act as a different person or company.

function mcpRequest(id: number, method: string, params: unknown, url = "https://example.com/mcp"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function as(caller: Caller, databaseUrl = DATABASE_URL) {
  const handler = createMcpHandler(() => createServer(env.DB, databaseUrl, caller, testServices()), { route: "/mcp" });
  async function rpc<T>(method: string, params: unknown, id = 1): Promise<RpcReply<T>> {
    const response = await handler.fetch(mcpRequest(id, method, params));
    expect(response.status).toBe(200);
    const body = await response.text();
    // The handler may answer as plain JSON or as one server-sent event ("data: {...}").
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json);
  }
  async function tool(name: string, args: Record<string, unknown>, id = 1): Promise<ToolResult> {
    return (await rpc<ToolResult>("tools/call", { name, arguments: args }, id)).result!;
  }
  async function rows(question: string, args: Record<string, unknown> = {}): Promise<Record<string, Cell>[]> {
    const result = await tool("answer_business_question", { question, ...args });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.structuredContent!.rows as Record<string, Cell>[];
  }
  return { rpc, tool, rows };
}

const sum = (rows: Record<string, Cell>[], column: string) => rows.reduce((total, row) => total + Number(row[column]), 0);

// ---------- The sales tools, against the real schema ----------

describe("sales tools", () => {
  const demo = as(salesCaller(DEMO));

  it("lists thirty-two tools, each with the right annotations", async () => {
    type Annotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
    const list = await demo.rpc<{ tools: { name: string; annotations?: Annotations }[] }>("tools/list", {});
    const tools = list.result!.tools;
    // [readOnly, destructive, idempotent] for every tool.
    const expected: Record<string, [boolean, boolean, boolean]> = {
      answer_business_question: [true, false, true],
      compare_designs: [true, false, true],
      describe_schema: [true, false, true],
      get_sales_summary: [true, false, true],
      show_dashboard: [true, false, true], // step 19: reads the company's sales, the person's draft, imports and reports
      list_orders: [true, false, true],
      list_company_members: [true, false, true],
      list_my_companies: [true, false, true],
      get_company_settings: [true, false, true],
      search_sales_policy: [true, false, true],
      find_products: [true, false, true],
      get_company_playbook: [true, false, true], // step 10: reads the company's own playbook
      open_order_form: [true, false, true], // step 09: only reads; the form's own button calls create_order
      // Step 16: replacing a document removes its old rules, so it is destructive (and confirmed first).
      add_policy_document: [false, true, true],
      create_order: [false, false, false], // adds an order each time
      update_company_settings: [false, false, true], // sets values
      // Step 16: overwriting or clearing what an admin wrote loses it (no history), so it is destructive and confirmed.
      update_company_playbook: [false, true, true],
      invite_member: [false, false, true], // a repeat returns the pending invitation
      remove_member: [false, true, true], // takes a person's access away
      view_draft: [true, false, true], // step 11: reads the person's own draft order
      add_to_draft: [false, false, false], // adds to the quantity each time
      clear_draft: [false, true, true], // throws the draft away; again changes nothing more
      submit_draft: [false, false, false], // adds one order
      bulk_import_orders: [false, false, false], // step 12: queues orders; sending the same CSV again imports them again
      get_import_status: [true, false, true], // step 12: reads the person's own imports
      start_sales_report: [false, false, false], // step 13: starts a report and a run; again starts a second
      get_report_status: [true, false, true], // step 13: reads the company's reports and the run's status
      generate_sales_report: [false, false, false], // step 14: the same report as a task; again starts a second
      approve_report: [false, false, true], // step 13: publishes a report once; approving again changes nothing more
    };
    expected.list_recent_events = [true, false, true]; // step 15: the fallback for clients without Events; reads the outbox
    expected.get_my_plan = [true, false, true]; // step 20: reads the company's plan and usage
    expected.upgrade_plan = [false, false, true]; // step 20: returns a checkout link; asking again returns a link again
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(expected).sort());
    for (const tool of tools) {
      const { readOnlyHint, destructiveHint, idempotentHint } = tool.annotations ?? {};
      expect([readOnlyHint, destructiveHint, idempotentHint], tool.name).toEqual(expected[tool.name]);
    }
  });

  it("get_sales_summary names each company's own currency in its text", async () => {
    // The other test company's settings say JPY (test/global-setup.ts); the writer company has
    // saved none, so it uses the default (PKR).
    const jpy = await as(salesCaller(OTHER_COMPANY)).tool("get_sales_summary", { group_by: "month" });
    expect(jpy.isError, jpy.content[0].text).toBeFalsy();
    expect(jpy.content[0].text).toMatch(/JPY [\d.]+ in all/);
    expect(jpy.content[0].text).not.toContain("PKR");
    const pkr = await as(salesCaller(WRITER_COMPANY)).tool("get_sales_summary", { group_by: "month" });
    expect(pkr.content[0].text).toMatch(/PKR [\d.]+ in all/);
  });

  it("describe_schema shows the five tables, company-first keys and the company's row counts", async () => {
    const result = await demo.tool("describe_schema", {});
    expect(result.isError).toBeFalsy();
    const tables = result.structuredContent!.tables as { table: string; rowsForYourCompany: number; keys: { kind: string; definition: string }[] }[];
    expect(tables.map((table) => table.table)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    const orders = tables.find((table) => table.table === "orders")!;
    expect(orders.rowsForYourCompany).toBe(141);
    expect(orders.keys).toContainEqual({ kind: "primary key", definition: "PRIMARY KEY (org_id, order_id)" });
    expect(orders.keys).toContainEqual({
      kind: "foreign key",
      definition: "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
    });
    expect(tables.find((table) => table.table === "order_items")!.keys).toContainEqual({
      kind: "check",
      definition: "CHECK ((quantity > 0))",
    });
  });

  it("monthly_revenue covers 12 months and adds up to the whole year", async () => {
    const months = await demo.rows("monthly_revenue");
    expect(months).toHaveLength(12);
    expect(months[0].month).toBe("2025-12");
    expect(months.at(-1)!.month).toBe("2026-11");
    expect(sum(months, "orders")).toBe(141);
    expect(sum(months, "revenue")).toBeCloseTo(5_088_230, 2);
  });

  it("filters by date: November 2026 only", async () => {
    const months = await demo.rows("monthly_revenue", { from: "2026-11-01", to: "2026-11-30" });
    expect(months.map((row) => row.month)).toEqual(["2026-11"]);
  });

  it("top lists respect the limit and are sorted by revenue", async () => {
    const top = await demo.rows("best_customers", { limit: 3 });
    expect(top).toHaveLength(3);
    expect(Number(top[0].revenue)).toBeGreaterThanOrEqual(Number(top[1].revenue));
    expect(Number(top[1].revenue)).toBeGreaterThanOrEqual(Number(top[2].revenue));
  });

  it("keeps the price at the time of sale (the copy on purpose)", async () => {
    const prices = await demo.rows("sale_prices_by_product");
    expect(prices.find((row) => row.product === "Basmati Rice 5kg")).toMatchObject({
      list_price: 2600,
      lowest_sale_price: 2450,
      highest_sale_price: 2600,
      different_prices: 2,
    });
  });

  it("finds products with no sales in a period (a product can exist without a sale)", async () => {
    const unsold = await demo.rows("products_not_sold", { from: "2026-04-01", to: "2026-11-30" });
    expect(unsold.map((row) => row.product)).toContain("Dates 1kg"); // sold only in March
  });

  // Ten questions, each with its own connection to Neon: slower than one tool call.
  it("every one of the ten questions runs", { timeout: 120_000 }, async () => {
    const list = await demo.rpc<{ tools: { name: string; inputSchema: { properties: { question: { enum: string[] } } } }[] }>("tools/list", {});
    const questions = list.result!.tools.find((tool) => tool.name === "answer_business_question")!.inputSchema.properties.question.enum;
    expect(questions).toHaveLength(10);
    for (const question of questions) {
      const rows = await demo.rows(question);
      // Over the whole year every product sold, so only products_not_sold may be empty.
      if (question !== "products_not_sold") expect(rows.length, question).toBeGreaterThan(0);
    }
  });

  it("refuses unknown questions and bad dates with errors the model can act on", async () => {
    expect((await demo.tool("answer_business_question", { question: "drop_all_tables" })).isError).toBe(true);
    expect((await demo.tool("answer_business_question", { question: "monthly_revenue", from: "last month" })).content[0].text).toContain("YYYY-MM-DD");
    const swapped = await demo.tool("answer_business_question", { question: "monthly_revenue", from: "2026-11-30", to: "2026-11-01" });
    expect(swapped.isError).toBe(true);
    expect(swapped.content[0].text).toContain("Swap");
    expect((await demo.tool("answer_business_question", { question: "top_products", limit: 500 })).isError).toBe(true);
  });

  it("reports a database failure without leaking connection details", async () => {
    const broken = as(salesCaller(DEMO), "postgresql://nobody:secret-password@127.0.0.1:1/none");
    const result = await broken.tool("answer_business_question", { question: "monthly_revenue" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("could not answer");
    expect(result.content[0].text).not.toContain("secret-password");
  });
});

describe("compare_designs", () => {
  const demo = as(salesCaller(DEMO));
  const differences = async (question: string) => {
    const result = await demo.tool("compare_designs", { question });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return (result.structuredContent!.differences as string[]).join("\n");
  };

  it("shows Karachi Foods' two cities in the sheet and one in 3NF", async () => {
    const text = await differences("customer_cities");
    // Step 16: names that come from the data are quoted, so they read as data, never as instructions.
    expect(text).toContain("\"Karachi Foods\" has 2 cities");
    expect(text).toContain("stores it once: \"Hyderabad\"");
  });

  it("shows the Drinks typo, the unreadable list rows and the missing revenue", async () => {
    const text = await differences("revenue_by_category");
    expect(text).toContain('"Drinks"');
    expect(text).toContain("4 flat rows hold lists");
    expect(text).toContain("5088230.00 from the normalized tables");
  });

  it("shows that counting rows does not count sales", async () => {
    expect(await differences("sales_lines")).toContain("276 rows but there are 282 sales lines");
  });

  it("flags cells with several products as breaking 1NF", async () => {
    expect(await differences("product_categories")).toContain("Breaks 1NF");
  });
});

// ---------- Production data tools: pages, summaries, a transactional write ----------

type Order = { order_no: string; order_date: string; customer: string; city: string; lines: number; total: number };

describe("list_orders (filters and cursor pagination)", () => {
  const demo = as(salesCaller(DEMO));
  async function page(args: Record<string, unknown>) {
    const result = await demo.tool("list_orders", args);
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.structuredContent as { orders: Order[]; nextCursor: string | null };
  }

  it("pages through every order exactly once, newest first", async () => {
    const seen: Order[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const result = await page({ limit: 50, ...(cursor ? { cursor } : {}) });
      seen.push(...result.orders);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(seen).toHaveLength(141); // three pages: 50, 50, 41
    expect(new Set(seen.map((order) => order.order_no)).size).toBe(141);
    const dates = seen.map((order) => order.order_date);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(sum(seen as unknown as Record<string, Cell>[], "total")).toBeCloseTo(5_088_230, 2);
  });

  it("puts the cursor in the text too, for clients that show the model only the text", async () => {
    const first = await demo.tool("list_orders", { limit: 10 });
    const cursor = (first.structuredContent as { nextCursor: string }).nextCursor;
    expect(cursor).toBeTruthy();
    expect(first.content[0].text).toContain(`cursor: "${cursor}"`);
    const last = await demo.tool("list_orders", { limit: 50, from: "2026-11-01" });
    expect(last.content[0].text).toContain("This is the last page.");
  });

  it("filters by date, customer and product", async () => {
    const november = await page({ from: "2026-11-01", to: "2026-11-30", limit: 50 });
    expect(november.orders.length).toBeGreaterThan(0);
    for (const order of november.orders) expect(order.order_date.startsWith("2026-11")).toBe(true);
    const karachi = await page({ customer: "karachi", limit: 50 });
    expect(karachi.orders.length).toBeGreaterThan(0);
    for (const order of karachi.orders) expect(order.customer).toContain("Karachi");
    const dates = await page({ product: "Dates 1kg", limit: 50 });
    for (const order of dates.orders) expect(order.order_date.startsWith("2026-03")).toBe(true);
  });

  it("treats % and _ in a filter as plain characters", async () => {
    expect((await page({ customer: "%" })).orders).toEqual([]);
  });

  it("refuses a cursor it did not make, with a way forward", async () => {
    const result = await demo.tool("list_orders", { cursor: "not-a-real-cursor" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Leave cursor out");
    expect((await demo.tool("list_orders", { limit: 500 })).isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  const demo = as(salesCaller(DEMO));
  async function summary(args: Record<string, unknown>) {
    const result = await demo.tool("get_sales_summary", args);
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.structuredContent as { total: { orders: number; revenue: number }; groups: Record<string, Cell>[] };
  }

  it("totals by month, product and customer agree with each other", async () => {
    const months = await summary({ group_by: "month" });
    expect(months.total).toEqual({ orders: 141, revenue: 5_088_230 });
    expect(months.groups).toHaveLength(12);
    expect(sum(months.groups, "revenue")).toBeCloseTo(5_088_230, 2);
    const products = await summary({ group_by: "product", limit: 3 });
    expect(products.groups).toHaveLength(3);
    expect(products.total.revenue).toBe(5_088_230);
    const customers = await summary({ group_by: "customer", from: "2026-11-01", to: "2026-11-30", limit: 20 });
    expect(sum(customers.groups, "revenue")).toBeCloseTo(customers.total.revenue, 2);
  });
});

describe("create_order (validated, one transaction)", () => {
  const writer = as(salesCaller(WRITER_COMPANY));
  const order = (args: Record<string, unknown>) => writer.tool("create_order", { customer_email: "buyer@writer.example", ...args });

  it("saves the order and its lines, priced at today's list price, with the next order number", async () => {
    const result = await order({ order_date: "2026-12-01", items: [{ product: "widget", quantity: 3 }, { product: "Gadget", quantity: 2 }] });
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      order_no: "SO-1000",
      order_date: "2026-12-01",
      customer: "Writer Buyer",
      city: "Quetta",
      total: 801,
      lines: [
        { product: "Widget", quantity: 3, unit_price: 100, line_total: 300 },
        { product: "Gadget", quantity: 2, unit_price: 250.5, line_total: 501 },
      ],
    });
    // The text names the company's currency (PKR until an admin changes it).
    expect(result.content[0].text).toContain("Total PKR 801.");
    const second = await order({ items: [{ product: "Widget", quantity: 1 }] });
    expect(second.structuredContent!.order_no).toBe("SO-1001");
    const listed = (await writer.tool("list_orders", {})).structuredContent as { orders: Order[] };
    expect(listed.orders.map((row) => row.order_no).sort()).toEqual(["SO-1000", "SO-1001"]);
  });

  it("names the company's own currency in its text, not a fixed one", async () => {
    // Step 10: the unit rule is in the descriptions and the text follows the company's setting.
    const admin = as(salesCaller(WRITER_COMPANY, "admin"));
    expect((await admin.tool("update_company_settings", { currency: "USD" })).isError).toBeFalsy();
    try {
      const result = await order({ items: [{ product: "Gadget", quantity: 1 }] });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(result.content[0].text).toContain("Total USD 250.5.");
      expect(result.content[0].text).not.toContain("PKR");
    } finally {
      expect((await admin.tool("update_company_settings", { currency: "PKR" })).isError).toBeFalsy();
    }
  });

  it("saves nothing when any line is wrong, and says so the same way for another company's product", async () => {
    const before = ((await writer.tool("list_orders", {})).structuredContent as { orders: Order[] }).orders.length;
    const unknown = await order({ items: [{ product: "Widget", quantity: 1 }, { product: "Secret Product", quantity: 1 }] });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toBe("No product named Secret Product was found in your company. Nothing was saved.");
    const nobody = await order({ customer_email: "secret@other.example", items: [{ product: "Widget", quantity: 1 }] });
    expect(nobody.content[0].text).toBe("No customer with the email secret@other.example was found in your company. Nothing was saved.");
    const after = ((await writer.tool("list_orders", {})).structuredContent as { orders: Order[] }).orders.length;
    expect(after).toBe(before);
  });

  it("refuses bad input with errors the model can act on", async () => {
    expect((await order({ items: [] })).isError).toBe(true);
    expect((await order({ items: [{ product: "Widget", quantity: 0 }] })).isError).toBe(true);
    const twice = await order({ items: [{ product: "Widget", quantity: 1 }, { product: "WIDGET", quantity: 2 }] });
    expect(twice.content[0].text).toContain("two lines");
    const future = await order({ order_date: "2999-01-01", items: [{ product: "Widget", quantity: 1 }] });
    expect(future.content[0].text).toContain("in the future");
    expect((await order({ customer_email: "not-an-email", items: [{ product: "Widget", quantity: 1 }] })).isError).toBe(true);
  });
});

// ---------- Tenant isolation: one company never sees another's rows ----------

describe("each company sees only its own sales", () => {
  const demo = as(salesCaller(DEMO));
  const other = as(salesCaller(OTHER_COMPANY));

  it("the demo company's answers never include the other company's customer", async () => {
    for (const question of ["best_customers", "repeat_customers", "customers_by_last_order"]) {
      const names = (await demo.rows(question, { limit: 20 })).map((row) => row.customer);
      expect(names, question).not.toContain("Other Co Secret Customer");
    }
    const revenue = await demo.rows("monthly_revenue");
    expect(sum(revenue, "revenue")).toBeCloseTo(5_088_230, 2); // the other company's 2,997 is not in it
  });

  it("the other company sees only its one sale, in every tool", async () => {
    expect((await other.rows("best_customers", { limit: 20 })).map((row) => row.customer)).toEqual(["Other Co Secret Customer"]);
    expect(await other.rows("average_order_value")).toEqual([{ orders: 1, revenue: 2997, average_order_value: 2997, largest_order: 2997 }]);
    const schema = await other.tool("describe_schema", {});
    const counts = (schema.structuredContent!.tables as { table: string; rowsForYourCompany: number }[]).map((table) => table.rowsForYourCompany);
    expect(counts).toEqual([1, 1, 1, 1, 1]);
    const cities = await other.tool("compare_designs", { question: "customer_cities" });
    expect((cities.structuredContent!.flat as { customer: string }[]).map((row) => row.customer)).toEqual(["Other Co Secret Customer"]);
  });

  it("a company with no sales gets empty answers, not someone else's", async () => {
    const empty = as(salesCaller("company-with-no-sales"));
    expect(await empty.rows("monthly_revenue")).toEqual([]);
    expect(await empty.rows("average_order_value")).toEqual([{ orders: 0, revenue: 0, average_order_value: 0, largest_order: 0 }]);
  });
});

describe("the Worker's database role (stockroom_app): least privilege", () => {
  async function attempt(sql: string): Promise<string> {
    const client = new Client({ connectionString: DATABASE_URL });
    client.on("error", () => undefined);
    await client.connect();
    try {
      await client.query(sql);
      return "allowed";
    } catch (error) {
      return (error as Error).message;
    } finally {
      await client.end();
    }
  }

  it("may SELECT the sales tables", async () => {
    expect(await attempt("SELECT count(*) FROM orders")).toBe("allowed");
  });

  it("has no BYPASSRLS, no superuser rights and is not in neon_superuser", async () => {
    const client = new Client({ connectionString: DATABASE_URL });
    client.on("error", () => undefined);
    await client.connect();
    try {
      const { rows } = await client.query(
        `SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole,
                pg_has_role(current_user, 'neon_superuser', 'MEMBER') AS in_neon_superuser
         FROM pg_roles WHERE rolname = current_user`,
      );
      expect(rows[0]).toEqual({ rolbypassrls: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false, in_neon_superuser: false });
    } finally {
      await client.end();
    }
  });

  it("may not update, delete, truncate, read the migration log or create tables", async () => {
    expect(await attempt("UPDATE products SET list_price = 1")).toContain("permission denied");
    expect(await attempt("UPDATE orders SET order_date = DATE '2000-01-01'")).toContain("permission denied");
    expect(await attempt("DELETE FROM orders")).toContain("permission denied");
    expect(await attempt("DELETE FROM order_items")).toContain("permission denied");
    expect(await attempt("TRUNCATE orders")).toContain("permission denied");
    expect(await attempt("INSERT INTO products (org_id, name, category_id, list_price) VALUES ('demo', 'x', 1, 1)")).toContain(
      "permission denied",
    );
    expect(await attempt("SELECT * FROM schema_migrations")).toContain("permission denied");
    expect(await attempt("CREATE TABLE hack (x int)")).toContain("permission denied");
  });
});

// ---------- Roles ----------

describe("list_company_members (admin only)", () => {
  it("lists the members of the admin's own company", async () => {
    const orgId = await addCompany("Role Company");
    const admin = await addPerson("Asma Admin", orgId, "admin");
    await addPerson("Muneeb Member", orgId, "member");
    await newPerson("admin"); // someone in another company, who must not appear

    const result = await as(admin).tool("list_company_members", {});
    expect(result.isError).toBeFalsy();
    const members = result.structuredContent!.members as { name: string; role: string }[];
    expect(members).toEqual([
      expect.objectContaining({ name: "Asma Admin", role: "admin" }),
      expect.objectContaining({ name: "Muneeb Member", role: "member" }),
    ]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const member = await newPerson("member");
    const result = await as(member).tool("list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
    expect(result.content[0].text).toContain("admin");
  });
});

// ---------- The Worker over HTTP: sign-in is required ----------

describe("the protected /mcp endpoint", () => {
  it("answers 401 with discovery info when no token is sent", async () => {
    const response = await exports.default.fetch(mcpRequest(1, "tools/list", {}, `${BASE}/mcp`));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
  });

  it("rejects a token it did not issue", async () => {
    const request = mcpRequest(1, "tools/list", {}, `${BASE}/mcp`);
    request.headers.set("authorization", "Bearer not-a-real-token");
    expect((await exports.default.fetch(request)).status).toBe(401);
  });

  it("publishes the protected-resource and authorization-server metadata", async () => {
    const resource = await (await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json<Record<string, unknown>>();
    expect(resource.resource).toBe(`${BASE}/mcp`);
    expect(resource.authorization_servers).toEqual([expect.stringContaining(BASE)]);

    const server = await (await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`)).json<Record<string, unknown>>();
    expect(server.client_id_metadata_document_supported).toBe(true);
    expect(server.registration_endpoint).toBeDefined(); // the DCR fallback
    expect(server.code_challenge_methods_supported).toContain("S256");
  });

  it("gives a new account a personal company with the user as admin", async () => {
    const email = `new-${crypto.randomUUID()}@example.com`;
    const response = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ name: "Sana", email, password: "a-long-test-password" }),
    });
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      'SELECT m."role" AS role, o."name" AS company FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'JOIN "organization" o ON o."id" = m."organizationId" WHERE u."email" = ?',
    )
      .bind(email)
      .first<{ role: string; company: string }>();
    expect(row).toEqual({ role: "admin", company: "Sana's company" });
  });

  it("serves the sign-in page with a strict content security policy", async () => {
    const response = await exports.default.fetch(`${BASE}/sign-in`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await response.text()).toContain("/api/auth");
  });

  it("answers 404 elsewhere", async () => {
    expect((await exports.default.fetch(`${BASE}/`)).status).toBe(404);
  });
});

// ---------- The Client ID Metadata Document fetcher ----------

describe("client metadata fetcher", () => {
  const stub = (status: number) => async () => new Response(status === 304 ? null : "{}", { status });

  it("refuses every redirect status", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      await expect(createMetadataFetch(stub(status))("https://client.example/oauth/client.json")).rejects.toBeInstanceOf(MetadataFetchError);
    }
  });

  it("passes 304 Not Modified and 200 through", async () => {
    expect((await createMetadataFetch(stub(304))("https://client.example/oauth/client.json")).status).toBe(304);
    expect((await createMetadataFetch(stub(200))("https://client.example/oauth/client.json")).status).toBe(200);
  });

  it("asks fetch not to follow redirects", async () => {
    let seen: RequestInit | undefined;
    await createMetadataFetch(async (_url, init) => {
      seen = init;
      return new Response("{}");
    })("https://client.example/oauth/client.json");
    expect(seen?.redirect).toBe("manual");
  });

  it("refuses http, IP addresses, localhost and credentials", async () => {
    const fetcher = createMetadataFetch(stub(200));
    for (const url of ["http://client.example/c.json", "https://127.0.0.1/c.json", "https://[::1]/c.json", "https://localhost/c.json", "https://u:p@client.example/c.json"]) {
      await expect(fetcher(url)).rejects.toBeInstanceOf(MetadataFetchError);
    }
  });
});
