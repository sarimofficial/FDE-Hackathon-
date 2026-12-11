// Step 09: the widgets, served as MCP Apps UI resources, the tools linked to them,
// and the widgets' own logic. Calls go through the real MCP path (createMcpHandler +
// createServer), as a host would, including the calls a widget makes back through
// the host with app.callServerTool.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { createServer } from "../src/server";
import { WIDGETS } from "../src/widgets";
import { contextFor, testServices } from "./context";
import { nextPageArguments, sortOrders, type Order, type OrdersPage } from "../widgets/orders-table/orders";
import { monthLabel, niceMax, shortPkr, toBars, type SalesSummary } from "../widgets/sales-chart/chart";
import { headline, isSettled, needsAnswer, percentDone, type ReportView } from "../widgets/report-task/progress";
import { createOrderArguments, estimateTotal, problems, type CreatedOrder, type FormOptions } from "../widgets/order-form/form";

const DATABASE_URL = inject("testDatabaseUrl");
const OWNER_URL = inject("testOwnerUrl");
const MIME = "text/html;profile=mcp-app";
// The same limit scripts/build-widgets.mjs enforces.
const BUDGET_BYTES = 512 * 1024;

type RpcReply<T> = { result?: T; error?: { code: number; message: string } };
type Listed = { resources: { uri: string; name: string; mimeType?: string }[] };
type Read = { contents: { uri: string; mimeType?: string; text?: string; _meta?: { ui?: Record<string, unknown> } }[] };

function as(orgId: string) {
  const caller = contextFor({ userId: `user-of-${orgId}`, orgId, role: "member" });
  const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, caller, testServices()), { route: "/mcp" });
  return async function rpc<T>(method: string, params: unknown): Promise<RpcReply<T>> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json);
  };
}

const widgets = Object.values(WIDGETS);

describe("widgets as UI resources", () => {
  it("lists the four widgets as MCP Apps resources", async () => {
    const listed = (await as("demo")<Listed>("resources/list", {})).result!;
    for (const widget of widgets) {
      const found = listed.resources.find((resource) => resource.uri === widget.uri);
      expect(found, widget.uri).toBeDefined();
      expect(found!.mimeType).toBe(MIME);
    }
  });

  it.each(widgets.map((widget) => [widget.name, widget] as const))("serves %s as one self-contained HTML file", async (_name, widget) => {
    const read = (await as("demo")<Read>("resources/read", { uri: widget.uri })).result!;
    expect(read.contents).toHaveLength(1);
    const [content] = read.contents;
    expect(content.mimeType).toBe(MIME);
    expect(content._meta?.ui?.prefersBorder).toBe(true);
    // No csp: the widget may load nothing from outside.
    expect(content._meta?.ui?.csp).toBeUndefined();
    const html = content.text!;
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<div id="root"></div>');
    expect(new TextEncoder().encode(html).length).toBeLessThan(BUDGET_BYTES);
    // Everything inlined: no script or stylesheet from another address.
    expect(html).not.toMatch(/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
  });

  it("serves every company the same static HTML, with no company's data in it", async () => {
    const demo = (await as("demo")<Read>("resources/read", { uri: WIDGETS.ordersTable.uri })).result!;
    const other = (await as("test-other-company")<Read>("resources/read", { uri: WIDGETS.ordersTable.uri })).result!;
    expect(other.contents[0].text).toBe(demo.contents[0].text);
    for (const id of ["demo", "test-other-company"]) expect(demo.contents[0].text).not.toContain(id);
  });
});

// ---------- Prompt 4: list_orders is linked to the OrdersTable ----------

type Tools = { tools: { name: string; annotations?: { readOnlyHint?: boolean }; _meta?: { ui?: { resourceUri?: string } } }[] };

describe("list_orders and the OrdersTable", () => {
  it("links list_orders to the orders table and keeps it read-only", async () => {
    const { tools } = (await as("demo")<Tools>("tools/list", {})).result!;
    const listOrders = tools.find((tool) => tool.name === "list_orders")!;
    expect(listOrders._meta?.ui?.resourceUri).toBe(WIDGETS.ordersTable.uri);
    expect(listOrders.annotations?.readOnlyHint).toBe(true);
  });

  it("still answers in text and structured rows, for clients without widgets", async () => {
    type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: OrdersPage };
    const result = (await as("demo")<Result>("tools/call", { name: "list_orders", arguments: { limit: 2 } })).result!;
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text.length).toBeGreaterThan(0);
    expect(result.structuredContent!.orders).toHaveLength(2);
  });

  it("loads the next page the way the widget does: same filters plus the cursor", async () => {
    type Result = { structuredContent?: OrdersPage };
    const rpc = as("demo");
    const input = { limit: 2, customer: undefined, junk: "dropped" };
    const first = (await rpc<Result>("tools/call", { name: "list_orders", arguments: { limit: 2 } })).result!.structuredContent!;
    expect(first.nextCursor).not.toBeNull();
    const args = nextPageArguments(input, first.nextCursor!);
    expect(args).toEqual({ limit: 2, cursor: first.nextCursor });
    const second = (await rpc<Result>("tools/call", { name: "list_orders", arguments: args })).result!.structuredContent!;
    const firstNumbers = first.orders.map((order) => order.order_no);
    for (const order of second.orders) expect(firstNumbers).not.toContain(order.order_no);
  });

  it("refuses another company's cursor, so Load more cannot cross companies", async () => {
    type Result = { isError?: boolean; structuredContent?: OrdersPage };
    const first = (await as("demo")<Result>("tools/call", { name: "list_orders", arguments: { limit: 1 } })).result!.structuredContent!;
    const stolen = (await as("test-other-company")<Result>("tools/call", { name: "list_orders", arguments: { limit: 1, cursor: first.nextCursor } })).result!;
    expect(stolen.isError).toBe(true);
  });
});

describe("OrdersTable sorting", () => {
  const rows: Order[] = [
    { order_no: 2, order_date: "2026-01-02", customer: "Bilal", city: "Lahore", lines: 3, total: 900 },
    { order_no: 10, order_date: "2026-01-01", customer: "ayesha", city: "Karachi", lines: 1, total: 15000 },
    { order_no: 5, order_date: "2026-01-03", customer: "Zara", city: "Multan", lines: 2, total: 900 },
  ];
  it("sorts numbers by value, not as text", () => {
    expect(sortOrders(rows, "order_no", true).map((r) => r.order_no)).toEqual([2, 5, 10]);
    expect(sortOrders(rows, "total", false).map((r) => r.order_no)).toEqual([10, 2, 5]);
  });
  it("sorts text without regard to case, and leaves the input alone", () => {
    expect(sortOrders(rows, "customer", true).map((r) => r.customer)).toEqual(["ayesha", "Bilal", "Zara"]);
    expect(rows[0].order_no).toBe(2);
  });
});

// ---------- Prompt 5: the SalesChart and the OrderForm ----------

type CallResult<T> = { isError?: boolean; content: { text: string }[]; structuredContent?: T };
const call = <T>(orgId: string, name: string, args: Record<string, unknown>) =>
  as(orgId)<CallResult<T>>("tools/call", { name, arguments: args }).then((reply) => reply.result!);

// A company of its own for the form tests, so the orders placed here change no count
// another test file expects (server.test.ts counts the writer company's orders).
const FORM_COMPANY = "test-form-company";

beforeAll(async () => {
  const owner = new Client({ connectionString: OWNER_URL });
  // Once closed, the Workers runtime reports "socket has been closed" as an error event; without a listener it is an unhandled rejection.
  owner.on("error", () => undefined);
  // As in the other test files: the socket's close after end() is not a failure.
  owner.on("error", () => undefined);
  await owner.connect();
  try {
    await owner.query("BEGIN");
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [FORM_COMPANY]);
    const existing = await owner.query("SELECT 1 FROM customers WHERE org_id = $1", [FORM_COMPANY]);
    if (existing.rowCount === 0) {
      await owner.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Grocery')", [FORM_COMPANY]);
      await owner.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Form Buyer', 'buyer@form.example', 'Hyderabad')", [FORM_COMPANY]);
      await owner.query(
        `INSERT INTO products (org_id, name, category_id, list_price)
         SELECT $1, p.name, c.category_id, p.price FROM categories c,
           (VALUES ('Atta 10kg', 1800.00), ('Sugar 1kg', 160.50)) AS p(name, price)
         WHERE c.org_id = $1`,
        [FORM_COMPANY],
      );
    }
    await owner.query("COMMIT");
  } finally {
    await owner.end();
  }
});

describe("get_sales_summary and the SalesChart", () => {
  it("links get_sales_summary to the chart, and open_order_form to the form, both read-only", async () => {
    const { tools } = (await as("demo")<Tools>("tools/list", {})).result!;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("get_sales_summary")!._meta?.ui?.resourceUri).toBe(WIDGETS.salesChart.uri);
    expect(byName.get("open_order_form")!._meta?.ui?.resourceUri).toBe(WIDGETS.orderForm.uri);
    for (const name of ["get_sales_summary", "open_order_form"]) expect(byName.get(name)!.annotations?.readOnlyHint, name).toBe(true);
    // create_order has no widget of its own and stays callable by the model.
    expect(byName.get("create_order")!._meta?.ui).toBeUndefined();
  });

  it("turns each grouping into bars the chart can draw", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const result = await call<SalesSummary>("demo", "get_sales_summary", { group_by, limit: 5 });
      expect(result.isError, result.content[0].text).toBeFalsy();
      const bars = toBars(result.structuredContent!);
      expect(bars.length, group_by).toBeGreaterThan(0);
      for (const bar of bars) {
        expect(bar.label, group_by).not.toBe("undefined");
        expect(bar.value, group_by).toBeGreaterThan(0);
      }
    }
  });
});

describe("open_order_form and the OrderForm", () => {
  it("fills the form with the caller's own customers and products only", async () => {
    const form = (await call<FormOptions>(FORM_COMPANY, "open_order_form", {})).structuredContent!;
    expect(form.customers).toEqual([{ name: "Form Buyer", email: "buyer@form.example", city: "Hyderabad" }]);
    expect(form.products).toEqual([
      { name: "Atta 10kg", category: "Grocery", list_price: 1800 },
      { name: "Sugar 1kg", category: "Grocery", list_price: 160.5 },
    ]);
    expect(form.truncated).toBe(false);
    expect(form.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Another company's form shows none of it, with a forged company argument (refused since step 16) or without one.
    const other = JSON.stringify([await call<FormOptions>("demo", "open_order_form", { org_id: FORM_COMPANY }), await call<FormOptions>("demo", "open_order_form", {})]);
    for (const marker of ["Form Buyer", "buyer@form.example", "Atta 10kg"]) expect(other).not.toContain(marker);
  });

  it("places the order the way the widget does: create_order called back with the form's arguments", async () => {
    const form = (await call<FormOptions>(FORM_COMPANY, "open_order_form", {})).structuredContent!;
    const lines = [{ product: "Atta 10kg", quantity: 2 }, { product: "Sugar 1kg", quantity: 4 }];
    expect(problems("buyer@form.example", form.today, form.today, lines)).toEqual([]);
    expect(estimateTotal(lines, form.products)).toBe(4242);
    const placed = await call<CreatedOrder>(FORM_COMPANY, "create_order", createOrderArguments("buyer@form.example", form.today, lines));
    expect(placed.isError, placed.content[0].text).toBeFalsy();
    expect(placed.structuredContent).toMatchObject({ customer: "Form Buyer", city: "Hyderabad", total: 4242 });
    // The new order is in the company's orders list, where the table widget shows it.
    const listed = (await call<OrdersPage>(FORM_COMPANY, "list_orders", {})).structuredContent!;
    expect(listed.orders.map((order) => order.order_no)).toContain(placed.structuredContent!.order_no);
  });

  it("cannot place an order in another company: the company comes from the caller, never the arguments", async () => {
    const before = (await call<OrdersPage>(FORM_COMPANY, "list_orders", { limit: 50 })).structuredContent!.orders.length;
    // Company "demo" sends the form company's customer and product, plus a forged company ID.
    const theirs = createOrderArguments("buyer@form.example", "2026-12-01", [{ product: "Atta 10kg", quantity: 1 }]);
    // Step 16: input schemas are strict, so the forged company field is refused before the tool runs...
    const forged = await call<CreatedOrder>("demo", "create_order", { ...theirs, org_id: FORM_COMPANY });
    expect(forged.isError).toBe(true);
    // ...and without it, the other company's customer is simply not one of the caller's.
    const refused = await call<CreatedOrder>("demo", "create_order", theirs);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Nothing was saved");
    const after = (await call<OrdersPage>(FORM_COMPANY, "list_orders", { limit: 50 })).structuredContent!.orders.length;
    expect(after).toBe(before);
  });
});

describe("the chart's and form's own logic", () => {
  const summary = (group_by: string, groups: SalesSummary["groups"]): SalesSummary => ({
    group_by, title: "t", from: null, to: null, total: { orders: 0, revenue: 0 }, groups,
  });

  it("labels bars by month, product or customer", () => {
    expect(toBars(summary("month", [{ month: "2026-03", orders: 1, revenue: 500 }]))).toEqual([{ label: "Mar 2026", value: 500, detail: "1 order" }]);
    expect(toBars(summary("product", [{ product: "Chai", category: "Tea", units: 3, revenue: 900 }]))[0]).toEqual({ label: "Chai", value: 900, detail: "3 units, Tea" });
    expect(toBars(summary("customer", [{ customer: "Ali", city: "Lahore", orders: 2, revenue: 70 }]))[0].detail).toBe("2 orders, Lahore");
    expect(monthLabel("2026-13")).toBe("2026-13");
  });

  it("rounds the axis up and shortens money", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(730)).toBe(1000);
    expect(niceMax(1800)).toBe(2000);
    expect(niceMax(2100)).toBe(2500);
    expect(shortPkr(950)).toBe("950");
    expect(shortPkr(12500)).toBe("12.5K");
    expect(shortPkr(3_000_000)).toBe("3M");
  });

  it("finds what is wrong with the form before it is sent", () => {
    const today = "2026-12-09";
    expect(problems("", today, today, [{ product: "A", quantity: 1 }])).toEqual(["Pick a customer."]);
    expect(problems("x@y.z", "2026-12-10", today, [{ product: "A", quantity: 1 }])).toEqual(["The date cannot be after today (2026-12-09)."]);
    expect(problems("x@y.z", today, today, [{ product: "A", quantity: 1 }, { product: "A", quantity: 2 }])).toEqual([
      "A is on two lines. Put it on one line with the total quantity.",
    ]);
    expect(problems("x@y.z", today, today, [{ product: "A", quantity: 0 }])).toEqual(["Each quantity must be a whole number from 1 to 1000."]);
    expect(problems("x@y.z", today, today, [{ product: "", quantity: 1 }])).toContain("Add at least one product.");
  });
});

// ---------- Prompt 6: descriptions that let the model pick the right widget ----------

describe("tool descriptions point the model to the right widget", () => {
  type Described = { tools: { name: string; description?: string }[] };
  // For each widget's tool: what its description must say it shows, and the tool it
  // sends the model to for the neighbouring kind of request.
  const expectations: [tool: string, shows: RegExp, pointsTo: string[]][] = [
    ["list_orders", /interactive table/, ["get_sales_summary"]],
    ["get_sales_summary", /bar chart/, ["list_orders"]],
    ["open_order_form", /order form/, ["create_order", "list_orders"]],
    ["create_order", /open_order_form/, []],
    ["answer_business_question", /get_sales_summary/, ["list_orders"]],
  ];

  it.each(expectations)("%s says what it shows and where to go instead", async (name, shows, pointsTo) => {
    const { tools } = (await as("demo")<Described>("tools/list", {})).result!;
    const description = tools.find((tool) => tool.name === name)!.description!;
    expect(description).toMatch(shows);
    for (const other of pointsTo) expect(description, `${name} should mention ${other}`).toContain(other);
  });

  it("names each widget's tool in the widget's own description", () => {
    expect(WIDGETS.ordersTable.description).toContain("list_orders");
    expect(WIDGETS.salesChart.description).toContain("get_sales_summary");
    expect(WIDGETS.orderForm.description).toContain("open_order_form");
  });
});

describe("the TaskStatus widget (step 14)", () => {
  it("is linked to generate_sales_report and get_report_status", async () => {
    const { tools } = (await as("demo")<Tools>("tools/list", {})).result!;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get("generate_sales_report")!._meta?.ui?.resourceUri).toBe(WIDGETS.taskStatus.uri);
    expect(byName.get("get_report_status")!._meta?.ui?.resourceUri).toBe(WIDGETS.taskStatus.uri);
    expect(WIDGETS.taskStatus.description).toContain("generate_sales_report");
  });

  const view = (fields: Partial<ReportView>): ReportView => ({ report_id: "r", year: 2026, status: "running", ...fields });

  it("works out the progress from the orders read, and knows when to stop asking", () => {
    expect(percentDone(view({ status: "queued" }))).toBe(0);
    expect(percentDone(view({ orders_read: 250, orders_total: 1000 }))).toBe(25);
    expect(percentDone(view({ orders_read: 5000, orders_total: 1000 }))).toBe(100);
    expect(percentDone(view({ orders_total: null }))).toBeNull();
    expect(percentDone(view({ status: "awaiting_approval" }))).toBe(100);
    for (const status of ["awaiting_approval", "published", "refused", "expired", "cancelled", "failed"] as const) expect(isSettled(status), status).toBe(true);
    for (const status of ["queued", "running", "awaiting_confirmation"] as const) expect(isSettled(status), status).toBe(false);
    expect(needsAnswer("awaiting_confirmation")).toBe(true);
    expect(needsAnswer("running")).toBe(false);
  });

  it("says the period and the state in words", () => {
    expect(headline(view({ years: 2 }))).toContain("2025 to 2026");
    expect(headline(view({ status: "awaiting_confirmation" }))).toContain("confirmation");
    expect(headline(view({ status: "cancelled" }))).toContain("cancelled");
    expect(headline(view({ status: "awaiting_approval" }))).toContain("draft");
  });
});
