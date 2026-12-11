// Step 12: bulk order imports through a queue.
//
// The tool (bulk_import_orders) and the consumer (src/imports/consumer.ts) are tested against a real
// Postgres, like every other tool. The queue itself is a stand-in (test/context.ts recordingQueue): the
// tool "sends" to it, and the tests hand the messages to the consumer themselves, in the order and the
// number of times they choose, through Cloudflare's own test helpers (createMessageBatch and
// getQueueResult), which show which messages the consumer acknowledged and which it asked to retry.
//
// What these tests prove (the step's two submission items, and the rules behind them):
//  - tenant isolation: the envelope is re-checked, and an import can never write into another company;
//  - authority at run time: a person removed or demoted mid-import has the remaining batches refused;
//  - idempotency: a message delivered twice, even at the same moment, creates each order once;
//  - retry or not: a database that cannot be reached is retried, a bad message or a bad row is not;
//  - the dead-letter consumer marks a message's rows failed, so the import still finishes.
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { GAVE_UP_REASON, handleQueue, retryDelay } from "../src/imports/consumer";
import { BATCH_SIZE, type CsvRow, inBatches, MAX_CSV_BYTES, MAX_ROWS, parseOrdersCsv } from "../src/imports/csv";
import { startImport } from "../src/imports/imports";
import { ImportMessage, isOrderImportsDlq, isOrderImportsQueue, messagesFor, ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../src/imports/message";
import { createServer } from "../src/server";
import type { Role } from "../src/identity";
import { envelopeFor } from "../src/tenancy/names";
import { salesDatabaseFor } from "../src/tenancy/router";
import { forTenant } from "../src/tenant";
import { confirmedCall, contextFor, recordingQueue, testServices } from "./context";

// Every test makes its own company (seeded through the owner connection) and then writes batches to a real
// Neon database over several connections, which can take a while from a laptop. The rest of the suite
// keeps its 30 seconds.
vi.setConfig({ testTimeout: 120_000 });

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
  const email = `${label}-${userId.slice(0, 8)}@imports.example`;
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
  admin: Person;
  customer: string; // an email that exists in this company
  dedicated: boolean;
}

// A fresh company with one customer and two products (Widget 100, Gadget 250.50) and one admin. Each test
// makes its own, so the tests never share order numbers or counts with each other or with other files.
async function newCompany({ dedicated = false }: { dedicated?: boolean } = {}): Promise<Company> {
  const orgId = `imp-${crypto.randomUUID().slice(0, 12)}`;
  // Step 20: background work is a paid feature, and the run re-checks the plan in the shared database: Pro here.
  await owner(SHARED_OWNER_URL, (db) => db.query("INSERT INTO company_plan (org_id, plan, status) VALUES ($1, 'pro', 'active')", [orgId]));
  const customer = `buyer@${orgId}.example`;
  await owner(dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL, async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Hardware')", [orgId]);
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Import Buyer', $2, 'Quetta')", [orgId, customer]);
    await db.query(
      `INSERT INTO products (org_id, name, category_id, list_price)
       SELECT $1, p.name, c.category_id, p.price FROM categories c, (VALUES ('Widget', 100.00), ('Gadget', 250.50)) AS p(name, price)
       WHERE c.org_id = $1`,
      [orgId],
    );
    await db.query("COMMIT");
  });
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(orgId, `Imports ${orgId}`, orgId, NOW())
    .run();
  if (dedicated) {
    await env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", NOW())
      .run();
  }
  const admin = await person("import-admin");
  await join(admin, orgId, "admin");
  return { orgId, admin, customer, dedicated };
}

const databaseOf = (company: Company) => (company.dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL);
const connectionOf = (company: Company) => (company.dedicated ? ENTERPRISE_URL : SHARED_URL);
const orderCount = async (company: Company) =>
  (await ownerRows<{ n: number }>(databaseOf(company), "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company.orgId]))[0]!.n;
const importRow = async (company: Company, importId: string) =>
  (
    await ownerRows<{ status: string; stopped_reason: string | null; finished_at: Date | null }>(
      databaseOf(company),
      "SELECT status, stopped_reason, finished_at FROM imports WHERE org_id = $1 AND import_id = $2",
      [company.orgId, importId],
    )
  )[0];

// ---------- talking to the server, the way src/index.ts does ----------

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

// Connects as one person of a company: the tenant context (role from D1 now, like resolveTenant) and the
// router's database, then every tool call goes through the real MCP handler.
async function connectAs(company: Company, who: Person, role: Role, queue = recordingQueue()) {
  const context = contextFor(
    { userId: who.userId, orgId: company.orgId, role },
    company.dedicated ? { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" } : {},
  );
  const route = salesDatabaseFor(BINDINGS, context);
  if (!route.ok) throw new Error(route.message);
  const handler = createMcpHandler(() => createServer(env.DB, route.connectionString, context, testServices(queue.queue)), { route: "/mcp" });
  // Step 16: bulk_import_orders asks the admin to type IMPORT first (tested in security.test.ts). These tests
  // are about the import itself, so the helper answers; any other call is returned as it is.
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
  return { context, tool, sent: queue.sent };
}

// ---------- the consumer, driven the way Cloudflare drives it ----------

let counter = 0;
async function deliver(queue: string, bodies: unknown[], deps: { db: D1Database; bindings: object } = DEPS) {
  const ids = bodies.map(() => `msg-${++counter}`);
  const batch = createMessageBatch(
    queue,
    bodies.map((body, index) => ({ id: ids[index]!, timestamp: new Date(), body, attempts: 1 })),
  );
  const ctx = createExecutionContext();
  await handleQueue(batch, deps);
  const result = await getQueueResult(batch, ctx);
  const acked = new Set(result.explicitAcks);
  const retried = new Set(result.retryMessages.map((retry) => retry.msgId));
  // retryAll is the whole-batch retry (batch.retryAll()), which does not mark the single messages.
  return { ids, acked: ids.map((id) => acked.has(id)), retried: ids.map((id) => retried.has(id)), retryAll: result.retryBatch.retry };
}

// An import recorded in Neon (what the tool does first) and its messages, split into small batches so a
// few rows make several messages. The CSV has 4 columns (customer_email, product, quantity, order_date).
const row = (rowNo: number, customer_email: string, product: string, quantity: string, order_date = ""): CsvRow => ({
  row_no: rowNo,
  customer_email,
  product,
  quantity,
  order_date,
  values: 4,
});
async function stage(company: Company, rows: CsvRow[], size = 2, who: Person = company.admin) {
  const importId = crypto.randomUUID();
  const envelope = envelopeFor({ orgId: company.orgId, userId: who.userId, requestId: crypto.randomUUID() });
  const messages = messagesFor(envelope, importId, 4, rows, size);
  await forTenant(
    connectionOf(company),
    { orgId: company.orgId },
    (pg) => startImport(pg, company.orgId, importId, who.userId, rows.length, messages.length),
    { readOnly: false },
  );
  return { importId, messages };
}
const goodRows = (company: Company, count: number, from = 2) =>
  Array.from({ length: count }, (_, index) => row(from + index, company.customer, index % 2 === 0 ? "Widget" : "Gadget", String((index % 5) + 1)));

async function status(company: Company, importId?: string, who: Person = company.admin) {
  const me = await connectAs(company, who, "admin");
  const result = await me.tool("get_import_status", importId ? { import_id: importId } : {});
  return { result, report: result.structuredContent as Record<string, any> | undefined };
}

// ===================================================================================================

describe("the CSV check (what the tool looks at before anything is queued)", () => {
  const ok = (text: string) => {
    const parsed = parseOrdersCsv(text);
    if (!parsed.ok) throw new Error(parsed.message);
    return parsed;
  };
  const refused = (text: string) => {
    const parsed = parseOrdersCsv(text);
    if (parsed.ok) throw new Error("expected the CSV to be refused");
    return parsed.message;
  };

  it("reads the columns in any order, with the file's own row numbers (the header is row 1)", () => {
    const parsed = ok("quantity,product,customer_email\n2,Widget,a@x.example\n3,Gadget,b@x.example");
    expect(parsed.rows.map((r) => [r.row_no, r.customer_email, r.product, r.quantity, r.order_date])).toEqual([
      [2, "a@x.example", "Widget", "2", ""],
      [3, "b@x.example", "Gadget", "3", ""],
    ]);
  });

  it("handles quotes, commas and line breaks inside a value, CRLF line ends, a byte-order mark and blank lines", () => {
    const parsed = ok('﻿Customer Email,Product,Quantity,Order-Date\r\na@x.example,"Widget, large ""XL""",4,2026-11-01\r\n\r\nb@x.example,Gadget,1,\r\n');
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({ row_no: 2, product: 'Widget, large "XL"', quantity: "4", order_date: "2026-11-01" });
    expect(parsed.rows[1]).toMatchObject({ row_no: 4, customer_email: "b@x.example" }); // the blank line 3 is skipped but counted
  });

  it("refuses a bad header with a message that says how to fix it", () => {
    expect(refused("customer_email,product\nx,y")).toContain("missing quantity");
    expect(refused("customer_email,product,quantity,price\nx,y,1,2")).toContain('unknown column(s): "price"');
    expect(refused("customer_email,product,quantity,product\nx,y,1,2")).toContain('"product" twice');
    expect(refused("")).toContain("empty");
    expect(refused("customer_email,product,quantity")).toContain("no rows");
    expect(refused('customer_email,product,quantity\n"x,y,1')).toContain("never ends");
  });

  it("refuses too many rows and too many bytes, counting bytes and not characters", () => {
    const header = "customer_email,product,quantity\n";
    expect(refused(header + "a@x.example,Widget,1\n".repeat(MAX_ROWS + 1))).toContain(`at most ${MAX_ROWS}`);
    expect(ok(header + "a@x.example,Widget,1\n".repeat(MAX_ROWS)).rows).toHaveLength(MAX_ROWS);
    expect(refused(header + `a@x.example,${"w".repeat(MAX_CSV_BYTES)},1`)).toContain("bytes");
    // 40,000 two-byte characters are 80,000 bytes: under the limit as bytes, so allowed; 50,000 are not.
    expect(parseOrdersCsv(header + `a@x.example,${"é".repeat(40_000)},1`).ok).toBe(true);
    expect(refused(header + `a@x.example,${"é".repeat(50_000)},1`)).toContain("bytes");
  });

  it("splits rows into batches of 50", () => {
    const rows = ok("customer_email,product,quantity\n" + "a@x.example,Widget,1\n".repeat(120)).rows;
    expect(inBatches(rows).map((batch) => batch.length)).toEqual([50, 50, 20]);
    expect(BATCH_SIZE).toBe(50);
  });
});

describe("the queue configuration", () => {
  // Step 18: in every environment (development, staging, production).
  it.each(Object.entries(ENVIRONMENTS))("%s binds a queue the code recognises, with the dead-letter queue and a consumer for it", (_name, config) => {
    const queue = config.queues.producers.find((p) => p.binding === "ORDER_IMPORTS")?.queue ?? "";
    expect(isOrderImportsQueue(queue)).toBe(true);
    const main = config.queues.consumers.find((c) => c.queue === queue);
    expect(isOrderImportsDlq(main?.dead_letter_queue ?? "")).toBe(true);
    expect(main?.max_retries).toBeGreaterThan(0);
    // Without a consumer, a dead-letter queue keeps its messages four days and then deletes them.
    expect(config.queues.consumers.some((c) => c.queue === main?.dead_letter_queue)).toBe(true);
    expect(queue).toContain("step-20");
  });

  it("production uses the names the tests use, and a name of another step or kind is not recognised", () => {
    expect(ENVIRONMENTS.production.queues.producers.find((p) => p.binding === "ORDER_IMPORTS")?.queue).toBe(ORDER_IMPORTS_QUEUE);
    expect(isOrderImportsDlq(ORDER_IMPORTS_DLQ)).toBe(true);
    expect(isOrderImportsQueue(ORDER_IMPORTS_DLQ)).toBe(false);
    expect(isOrderImportsQueue("learn-mcp-step-17-order-imports")).toBe(false);
    expect(isOrderImportsQueue("learn-mcp-step-20-events")).toBe(false);
  });

  it("waits longer before each retry, up to five minutes", () => {
    expect([1, 2, 3, 4].map(retryDelay)).toEqual([10, 20, 40, 80]);
    expect(retryDelay(50)).toBe(300);
  });
});

describe("bulk_import_orders (the producer)", () => {
  it("records the import, sends one message per 50 rows with the tenant envelope, and answers at once", async () => {
    const company = await newCompany();
    const me = await connectAs(company, company.admin, "admin");
    const csv = "customer_email,product,quantity\n" + `${company.customer},Widget,1\n`.repeat(120);
    const result = await me.tool("bulk_import_orders", { csv });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "queued", total_rows: 120, batches: 3 });
    expect(result.content[0]!.text).toContain("NOT finished");

    // The messages: 50, 50 and 20 rows, rows numbered from 2, every one wrapped in the caller's envelope.
    expect(me.sent.map((message) => message.rows.length)).toEqual([50, 50, 20]);
    expect(me.sent.flatMap((message) => message.rows.map((r) => r.row_no))).toEqual(Array.from({ length: 120 }, (_, i) => i + 2));
    for (const message of me.sent) {
      expect(ImportMessage.safeParse(message).success).toBe(true);
      expect(message.envelope).toMatchObject({ orgId: company.orgId, userId: company.admin.userId, requestId: me.context.requestId });
      expect(message.import_id).toBe(result.structuredContent!.import_id);
    }
    // Recorded in Neon for this company and person, still queued: nothing has been written yet.
    const importId = result.structuredContent!.import_id as string;
    expect(await importRow(company, importId)).toMatchObject({ status: "queued" });
    expect(await orderCount(company)).toBe(0);
  });

  it("takes the company and person from the verified caller, never from the arguments", async () => {
    const company = await newCompany();
    const other = await newCompany();
    const me = await connectAs(company, company.admin, "admin");
    const forged = { org_id: other.orgId, orgId: other.orgId, envelope: { orgId: other.orgId, userId: "someone-else" }, user_id: "x" };
    // Step 16: input schemas are strict, so a call that carries these fields is refused before anything is
    // recorded or queued...
    const refused = await me.tool("bulk_import_orders", { csv: `customer_email,product,quantity\n${company.customer},Widget,1`, ...forged });
    expect(refused.isError).toBe(true);
    expect(me.sent).toEqual([]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM imports WHERE org_id = ANY($1)", [[company.orgId, other.orgId]])).toEqual([]);
    // ...and without them, the import is the caller's own.
    const result = await me.tool("bulk_import_orders", { csv: `customer_email,product,quantity\n${company.customer},Widget,1` });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(me.sent[0]!.envelope).toMatchObject({ orgId: company.orgId, userId: company.admin.userId });
    expect(JSON.stringify(me.sent)).not.toContain(other.orgId);
    expect(await importRow(other, result.structuredContent!.import_id as string)).toBeUndefined();
  });

  it("is for company admins only: a member is refused, and nothing is recorded or queued", async () => {
    const company = await newCompany();
    const member = await person("import-member");
    await join(member, company.orgId, "member");
    const me = await connectAs(company, member, "member");
    const result = await me.tool("bulk_import_orders", { csv: `customer_email,product,quantity\n${company.customer},Widget,1` });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Forbidden (403)");
    expect(me.sent).toEqual([]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM imports WHERE org_id = $1", [company.orgId])).toEqual([]);
  });

  it("refuses a bad header or an oversized file with a clear error, and queues nothing", async () => {
    const company = await newCompany();
    const me = await connectAs(company, company.admin, "admin");
    const badHeader = await me.tool("bulk_import_orders", { csv: "email,item,count\nx,y,1" });
    expect(badHeader.isError).toBe(true);
    expect(badHeader.content[0]!.text).toContain("Nothing was imported");
    const tooMany = await me.tool("bulk_import_orders", {
      csv: "customer_email,product,quantity\n" + "a@x.example,Widget,1\n".repeat(MAX_ROWS + 1),
    });
    expect(tooMany.isError).toBe(true);
    expect(me.sent).toEqual([]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM imports WHERE org_id = $1", [company.orgId])).toEqual([]);
  });

  it("when the queue cannot be reached, says so, and marks the import failed instead of leaving it waiting", async () => {
    const company = await newCompany();
    const me = await connectAs(company, company.admin, "admin", recordingQueue(new Error("queue unavailable")));
    const result = await me.tool("bulk_import_orders", { csv: `customer_email,product,quantity\n${company.customer},Widget,1` });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("nothing was imported");
    const [recorded] = await ownerRows<{ status: string; stopped_reason: string }>(SHARED_OWNER_URL, "SELECT status, stopped_reason FROM imports WHERE org_id = $1", [company.orgId]);
    expect(recorded).toMatchObject({ status: "failed" });
    expect(recorded!.stopped_reason).toContain("could not be queued");
  });
});

describe("the queue consumer: rows", () => {
  it("creates the good rows as real orders, and records each bad row as failed with its own reason", async () => {
    const company = await newCompany();
    const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
    const rows = [
      row(2, company.customer, "Widget", "3", "2026-11-01"), // good: a dated order
      row(3, company.customer, "gadget", "2"), // good: product in another case, no date means today
      row(4, "not-an-email", "Widget", "1"), // bad_email
      row(5, company.customer, "Widget", "abc"), // bad_quantity
      row(6, company.customer, "Widget", "0"), // bad_quantity
      row(7, company.customer, "Widget", "1001"), // bad_quantity
      row(8, company.customer, "Widget", "2.5"), // bad_quantity
      row(9, "nobody@nowhere.example", "Widget", "1"), // unknown_customer
      row(10, company.customer, "Sprocket", "1"), // unknown_product
      row(11, company.customer, "Widget", "1", "2026-02-31"), // bad_date
      row(12, company.customer, "Widget", "1", "2999-01-01"), // future_date
      row(13, company.customer, "", "1"), // bad_product
      { ...row(14, company.customer, "Widget", "1"), values: 3 }, // wrong_column_count
    ];
    const { importId, messages } = await stage(company, rows, 50);
    expect(messages).toHaveLength(1);
    const result = await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(result.acked).toEqual([true]);
    expect(result.retried).toEqual([false]);

    // Two real orders, priced at the products' list prices, one line each.
    const orders = await ownerRows<{ order_no: string; order_date: string; product: string; quantity: number; unit_price: string }>(
      SHARED_OWNER_URL,
      `SELECT o.order_no, o.order_date::text, p.name AS product, i.quantity, i.unit_price::text
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE o.org_id = $1 ORDER BY o.order_id`,
      [company.orgId],
    );
    expect(orders).toEqual([
      { order_no: "SO-1000", order_date: "2026-11-01", product: "Widget", quantity: 3, unit_price: "100.00" },
      { order_no: "SO-1001", order_date: today, product: "Gadget", quantity: 2, unit_price: "250.50" },
    ]);

    const { report, result: toolResult } = await status(company, importId);
    expect(toolResult.isError).toBeFalsy();
    expect(report).toMatchObject({ status: "finished", finished: true, total_rows: 13, rows_created: 2, rows_failed: 11, rows_waiting: 0 });
    const byCode = Object.fromEntries((report!.failures as { code: string; rows: number; example_rows: number[] }[]).map((f) => [f.code, f]));
    expect(byCode.bad_quantity).toMatchObject({ rows: 4, example_rows: [5, 6, 7, 8] });
    expect(byCode.bad_email).toMatchObject({ rows: 1, example_rows: [4] });
    expect(byCode.unknown_customer).toMatchObject({ rows: 1, example_rows: [9] });
    expect(byCode.unknown_product).toMatchObject({ rows: 1, example_rows: [10] });
    expect(byCode.bad_date).toMatchObject({ rows: 1, example_rows: [11] });
    expect(byCode.future_date).toMatchObject({ rows: 1, example_rows: [12] });
    expect(byCode.bad_product).toMatchObject({ rows: 1, example_rows: [13] });
    expect(byCode.wrong_column_count).toMatchObject({ rows: 1, example_rows: [14] });
    expect(toolResult.content[0]!.text).toContain("It is finished.");
  });

  it("is idempotent: the same message delivered twice, even at the same moment, creates each order once", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 4), 4);
    // Twice at the same moment: the import is locked, so the second copy waits and then finds every row recorded.
    await Promise.all([deliver(ORDER_IMPORTS_QUEUE, messages), deliver(ORDER_IMPORTS_QUEUE, messages)]);
    expect(await orderCount(company)).toBe(4);
    // And again later, as a retry after a crash would.
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(await orderCount(company)).toBe(4);
    const recorded = await ownerRows(SHARED_OWNER_URL, "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY 1", [company.orgId, importId]);
    expect(recorded).toEqual([{ row_no: 2 }, { row_no: 3 }, { row_no: 4 }, { row_no: 5 }]);
    expect((await importRow(company, importId))?.status).toBe("finished");
  });

  it("a retry after a batch only half-written (one row recorded) creates the rest and no duplicate", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 3), 3);
    // Row 2 was already recorded by an earlier attempt (with its order).
    await owner(SHARED_OWNER_URL, async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
      await db.query("INSERT INTO orders (org_id, order_no, order_date, customer_id) SELECT $1, 'SO-1000', DATE '2026-12-01', customer_id FROM customers WHERE org_id = $1", [company.orgId]);
      await db.query("INSERT INTO import_rows (org_id, import_id, row_no, outcome, order_no) VALUES ($1, $2, 2, 'created', 'SO-1000')", [company.orgId, importId]);
      await db.query("COMMIT");
    });
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(await orderCount(company)).toBe(3); // the earlier one plus rows 3 and 4: row 2 was not created again
    expect((await status(company, importId)).report).toMatchObject({ status: "finished", rows_created: 3, rows_failed: 0 });
  });

  it("works through the whole path: the tool queues a file, the consumer imports it, the status tool reports it", async () => {
    const company = await newCompany();
    const me = await connectAs(company, company.admin, "admin");
    const csv =
      "customer_email,product,quantity,order_date\n" +
      `${company.customer},Widget,2,2026-11-05\n` +
      `${company.customer},Gadget,x,\n` + // a bad row
      `${company.customer},Gadget,1,\n`;
    const started = await me.tool("bulk_import_orders", { csv });
    expect(started.isError, started.content[0]?.text).toBeFalsy();
    const importId = started.structuredContent!.import_id as string;
    expect((await status(company, importId)).report).toMatchObject({ status: "queued", finished: false, rows_created: 0, rows_waiting: 3 });

    await deliver(ORDER_IMPORTS_QUEUE, me.sent);
    const { report, result } = await status(company); // no import_id: the latest one
    expect(report).toMatchObject({ import_id: importId, status: "finished", finished: true, rows_created: 2, rows_failed: 1, rows_waiting: 0 });
    expect(report!.failures).toEqual([expect.objectContaining({ code: "bad_quantity", rows: 1, example_rows: [3] })]);
    expect(result.content[0]!.text).toContain("bad_quantity x1 (rows 3)");
    expect(await orderCount(company)).toBe(2);
  });

  it("writes to a dedicated company's own database, through the tenant router, and never to the shared one", async () => {
    const company = await newCompany({ dedicated: true });
    const me = await connectAs(company, company.admin, "admin");
    const started = await me.tool("bulk_import_orders", { csv: `customer_email,product,quantity\n${company.customer},Widget,2\n${company.customer},Gadget,1` });
    expect(started.isError, started.content[0]?.text).toBeFalsy();
    await deliver(ORDER_IMPORTS_QUEUE, me.sent);
    expect(await orderCount(company)).toBe(2); // in the enterprise database
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM orders WHERE org_id = $1", [company.orgId])).toEqual([]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM imports WHERE org_id = $1", [company.orgId])).toEqual([]);
    expect((await status(company, started.structuredContent!.import_id as string)).report).toMatchObject({ status: "finished", rows_created: 2 });
  });
});

describe("authority at run time: the person is checked again before every batch is written", () => {
  it("a person REMOVED mid-import: the first batch is written, the remaining batches are refused, and nothing more is written", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 6), 2); // three messages of two rows
    expect(messages).toHaveLength(3);

    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
    expect(await orderCount(company)).toBe(2);
    expect((await importRow(company, importId))?.status).toBe("running");

    await leave(company.admin, company.orgId); // removed from the company while the import is in the queue

    const rest = await deliver(ORDER_IMPORTS_QUEUE, [messages[1], messages[2]]);
    expect(rest.acked).toEqual([true, true]); // answered once: a refusal is final, never retried
    expect(rest.retried).toEqual([false, false]);
    expect(await orderCount(company)).toBe(2); // the refused batches wrote nothing
    const refused = await importRow(company, importId);
    expect(refused).toMatchObject({ status: "refused" });
    expect(refused!.stopped_reason).toContain("no longer a member");
    expect(refused!.finished_at).not.toBeNull();
    // Even a later delivery of the first message changes nothing.
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0], messages[2]]);
    expect(await orderCount(company)).toBe(2);
  });

  it("a person DEMOTED from admin to member mid-import: the remaining batches are refused, with the reason", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 4), 2);
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
    await setRole(company.admin, company.orgId, "member");
    await deliver(ORDER_IMPORTS_QUEUE, [messages[1]]);
    expect(await orderCount(company)).toBe(2);
    const refused = await importRow(company, importId);
    expect(refused).toMatchObject({ status: "refused" });
    expect(refused!.stopped_reason).toContain("no longer a company admin");
  });

  it("the status tool says the import was refused, and how many rows never ran", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 6), 2);
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
    await setRole(company.admin, company.orgId, "member");
    await deliver(ORDER_IMPORTS_QUEUE, [messages[1], messages[2]]);
    // The person is a member now, so they read their own import as a member (get_import_status is not admin-only).
    const me = await connectAs(company, company.admin, "member");
    const result = await me.tool("get_import_status", { import_id: importId });
    expect(result.structuredContent).toMatchObject({ status: "refused", finished: true, rows_created: 2, rows_failed: 0, rows_waiting: 4 });
    expect(result.content[0]!.text).toContain("Stopped: The person who started this import is no longer a company admin");
  });

  it("a person still an admin (an 'owner' too) keeps importing", async () => {
    const company = await newCompany();
    await setRole(company.admin, company.orgId, "owner");
    const { importId, messages } = await stage(company, goodRows(company, 4), 2);
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(await orderCount(company)).toBe(4);
    expect((await importRow(company, importId))?.status).toBe("finished");
  });
});

describe("tenant isolation: the envelope is re-checked, and an import cannot write into another company", () => {
  it("an envelope that names ANOTHER company finds no such import there: dropped, and nothing is written anywhere", async () => {
    const company = await newCompany();
    const other = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 2), 2);
    const forged = { ...messages[0]!, envelope: { ...messages[0]!.envelope, orgId: other.orgId } };
    const result = await deliver(ORDER_IMPORTS_QUEUE, [forged]);
    expect(result.acked).toEqual([true]); // a message that can never succeed is not retried
    expect(await orderCount(company)).toBe(0);
    expect(await orderCount(other)).toBe(0);
    expect((await importRow(company, importId))?.status).toBe("queued"); // untouched
  });

  it("an envelope with the right company but ANOTHER person (even a real admin of it) is dropped", async () => {
    const company = await newCompany();
    const colleague = await person("import-colleague");
    await join(colleague, company.orgId, "admin");
    const { importId, messages } = await stage(company, goodRows(company, 2), 2);
    const forged = { ...messages[0]!, envelope: { ...messages[0]!.envelope, userId: colleague.userId } };
    await deliver(ORDER_IMPORTS_QUEUE, [forged]);
    expect(await orderCount(company)).toBe(0);
    expect((await importRow(company, importId))?.status).toBe("queued");
  });

  it("rows that name ANOTHER company's customer or product fail as unknown: the order is never written there", async () => {
    const company = await newCompany();
    const other = await newCompany();
    const rows = [
      row(2, other.customer, "Widget", "1"), // the other company's customer
      row(3, company.customer, "Widget", "1"), // this company's own: good
    ];
    const { importId, messages } = await stage(company, rows, 50);
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(await orderCount(other)).toBe(0);
    expect(await orderCount(company)).toBe(1);
    const { report } = await status(company, importId);
    expect(report).toMatchObject({ rows_created: 1, rows_failed: 1 });
    expect(report!.failures[0]).toMatchObject({ code: "unknown_customer", example_rows: [2] });
  });

  it("refuses an unsafe company or user ID in the envelope as a malformed message", async () => {
    const company = await newCompany();
    const { messages } = await stage(company, goodRows(company, 2), 2);
    for (const envelope of [
      { ...messages[0]!.envelope, orgId: `x:org:${company.orgId}` },
      { ...messages[0]!.envelope, orgId: "" },
      { ...messages[0]!.envelope, userId: "a b" },
    ]) {
      const result = await deliver(ORDER_IMPORTS_QUEUE, [{ ...messages[0]!, envelope }]);
      expect(result.acked).toEqual([true]);
    }
    expect(await orderCount(company)).toBe(0);
  });

  it("get_import_status shows only the caller's own imports: not a colleague's, not another company's", async () => {
    const company = await newCompany();
    const other = await newCompany();
    const colleague = await person("import-colleague");
    await join(colleague, company.orgId, "admin");
    const { importId } = await stage(company, goodRows(company, 2), 2);
    expect((await status(company, importId)).report?.import_id).toBe(importId);
    for (const [asCompany, who] of [
      [company, colleague], // same company, another person
      [other, other.admin], // another company
    ] as const) {
      const me = await connectAs(asCompany, who, "admin");
      const named = await me.tool("get_import_status", { import_id: importId });
      expect(named.isError).toBe(true);
      expect(named.content[0]!.text).toContain("None of your imports");
      const latest = await me.tool("get_import_status", {});
      expect(latest.isError).toBe(true);
      expect(JSON.stringify(latest)).not.toContain(importId);
    }
  });
});

describe("the queue consumer: retry or not", () => {
  it("does NOT retry a body that is not a valid message: the same bytes would fail the same way", async () => {
    const result = await deliver(ORDER_IMPORTS_QUEUE, ["not an object", { kind: "something-else" }, null, { kind: "order-import-batch", rows: [] }]);
    expect(result.acked).toEqual([true, true, true, true]);
    expect(result.retried).toEqual([false, false, false, false]);
  });

  it("RETRIES when the sales database cannot be reached, and writes nothing", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 2), 2);
    const unreachable = { db: env.DB, bindings: { HYPERDRIVE: { connectionString: "postgresql://nobody:nothing@127.0.0.1:1/none" } } };
    const result = await deliver(ORDER_IMPORTS_QUEUE, messages, unreachable);
    expect(result.retried).toEqual([true]);
    expect(result.acked).toEqual([false]);
    expect(await orderCount(company)).toBe(0);
    expect((await importRow(company, importId))?.status).toBe("queued");
    // The next attempt, when the database is back, writes everything, once.
    await deliver(ORDER_IMPORTS_QUEUE, messages);
    expect(await orderCount(company)).toBe(2);
  });

  it("RETRIES when the company's database binding is missing (the router fails closed, never to the shared database)", async () => {
    const company = await newCompany({ dedicated: true });
    const { messages } = await stage(company, goodRows(company, 2), 2);
    const missing = { db: env.DB, bindings: { HYPERDRIVE: { connectionString: SHARED_URL } } }; // no HYPERDRIVE_ENTERPRISE
    const result = await deliver(ORDER_IMPORTS_QUEUE, messages, missing);
    expect(result.retried).toEqual([true]);
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM orders WHERE org_id = $1", [company.orgId])).toEqual([]);
  });

  it("retries a batch from a queue it does not know, instead of dropping the messages", async () => {
    const result = await deliver("learn-mcp-step-99-something-else", [{ any: "thing" }]);
    expect(result.retryAll).toBe(true);
    expect(result.acked).toEqual([false]);
  });
});

describe("the dead-letter queue consumer", () => {
  it("marks the rows of a message that ran out of retries as failed, so the import still finishes", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 6), 2); // three messages
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]); // batch 1 imported
    const dead = await deliver(ORDER_IMPORTS_DLQ, [messages[1]]); // batch 2 never could be written
    expect(dead.acked).toEqual([true]);
    expect((await importRow(company, importId))?.status).toBe("running"); // batch 3 is still to come
    await deliver(ORDER_IMPORTS_QUEUE, [messages[2]]); // batch 3 imported

    expect(await orderCount(company)).toBe(4);
    const { report } = await status(company, importId);
    expect(report).toMatchObject({ status: "finished", finished: true, rows_created: 4, rows_failed: 2, rows_waiting: 0 });
    expect(report!.failures).toEqual([{ code: "gave_up", rows: 2, example_rows: [4, 5], example_reason: GAVE_UP_REASON }]);
    // Step 16 (SECURITY.md row 6): the batches ran for the person who started the import, the dead letter for no one,
    // and the audit log says which is which.
    const audit = await ownerRows<{ actor_kind: string; actor: string; tool: string; outcome: string }>(
      databaseOf(company),
      "SELECT actor_kind, actor, tool, outcome FROM public.audit_log WHERE org_id = $1 AND tool LIKE 'imports.%' ORDER BY id",
      [company.orgId],
    );
    expect(audit).toEqual([
      { actor_kind: "person", actor: company.admin.userId, tool: "imports.batch", outcome: "ok" },
      { actor_kind: "service", actor: "service:imports-dead-letter", tool: "imports.dead_letter", outcome: "ok" },
      { actor_kind: "person", actor: company.admin.userId, tool: "imports.batch", outcome: "ok" },
    ]);
  });

  it("finishes an import whose LAST batch is the dead one, and skips rows that were already recorded", async () => {
    const company = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 4), 2);
    await deliver(ORDER_IMPORTS_QUEUE, [messages[0]]);
    await deliver(ORDER_IMPORTS_DLQ, [messages[1], messages[0]]); // the second message dies; a stray copy of the first is ignored
    expect(await orderCount(company)).toBe(2);
    expect((await status(company, importId)).report).toMatchObject({ status: "finished", rows_created: 2, rows_failed: 2 });
  });

  it("does nothing to an import that was refused, and ignores another company's import", async () => {
    const company = await newCompany();
    const other = await newCompany();
    const { importId, messages } = await stage(company, goodRows(company, 2), 2);
    const forged = { ...messages[0]!, envelope: { ...messages[0]!.envelope, orgId: other.orgId } };
    await deliver(ORDER_IMPORTS_DLQ, [forged]);
    expect((await importRow(company, importId))?.status).toBe("queued");
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM import_rows WHERE org_id = $1", [company.orgId])).toEqual([]);

    await leave(company.admin, company.orgId);
    await deliver(ORDER_IMPORTS_QUEUE, messages); // refused
    await deliver(ORDER_IMPORTS_DLQ, messages); // a refused import is not touched again
    expect((await importRow(company, importId))?.status).toBe("refused");
    expect(await ownerRows(SHARED_OWNER_URL, "SELECT 1 FROM import_rows WHERE org_id = $1", [company.orgId])).toEqual([]);
  });
});

describe("get_import_status keeps its answer small", () => {
  it("summarizes a thousand failed rows into a few reasons, each with at most ten row numbers", async () => {
    const company = await newCompany();
    const importId = crypto.randomUUID();
    await owner(SHARED_OWNER_URL, async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
      await db.query("INSERT INTO imports (org_id, import_id, created_by, total_rows, batches, status, finished_at) VALUES ($1, $2, $3, 1000, 20, 'finished', now())", [
        company.orgId,
        importId,
        company.admin.userId,
      ]);
      // 1,000 failed rows spread over 12 different reasons (a..l).
      await db.query(
        `INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason_code, reason)
         SELECT $1, $2, g, 'failed', chr(97 + g % 12), 'Reason number ' || chr(97 + g % 12) FROM generate_series(2, 1001) AS g`,
        [company.orgId, importId],
      );
      await db.query("COMMIT");
    });
    const { report, result } = await status(company, importId);
    expect(report).toMatchObject({ rows_failed: 1000, rows_created: 0, rows_waiting: 0 });
    expect(report!.failures).toHaveLength(8); // at most 8 reasons
    for (const group of report!.failures as { example_rows: number[] }[]) expect(group.example_rows.length).toBeLessThanOrEqual(10);
    expect(JSON.stringify(result).length).toBeLessThan(4_000);
  });
});
