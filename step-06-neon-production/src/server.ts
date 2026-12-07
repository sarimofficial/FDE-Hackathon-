import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Caller, toRole } from "./identity";
import {
  createOrder,
  decodeCursor,
  listOrders,
  OrderInputError,
  SUMMARY_GROUP_NAMES,
  SUMMARY_GROUPS,
  salesSummary,
} from "./orders";
import {
  answerQuestion,
  COMPARISON_NAMES,
  COMPARISONS,
  compareDesigns,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
} from "./sales";
import { forTenant } from "./tenant";

// Stockroom's sales assistant, step 06: tools over the company's sales in Neon
// Postgres, reached through Hyperdrive. Every tool:
// - runs only SQL written and reviewed in src/sales.ts and src/orders.ts (the model
//   never sends SQL),
// - goes through forTenant (src/tenant.ts), which sets the caller's company, from the
//   verified token, for one transaction; row-level security then hides and refuses
//   every other company's rows,
// - connects as stockroom_app, which may read the sales tables and add orders, and
//   nothing else (no UPDATE, DELETE, TRUNCATE or schema change, no BYPASSRLS).

// A value in a row: text, a number, a yes/no or empty.
const Cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const Rows = z.array(z.record(z.string(), Cell));

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date like 2026-11-01 (YYYY-MM-DD)." })
  .refine((value) => !Number.isNaN(Date.parse(value)), { error: "Not a real date." });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Adds a new order; changes or removes nothing, but calling it twice adds two orders.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

// "Today" for Stockroom's customers, who are in Pakistan (UTC+5, no daylight saving).
function todayInPakistan(): string {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// A recoverable error: the model reads the text and can try something else.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Database problems are reported to the model in general terms, so table internals
// and connection details never reach a chat. The log gets only Postgres's error code
// and constraint name, never its message or detail: those can quote row values
// (for example "Key (org_id, email)=(...) already exists"), and rows stay out of logs.
function databaseError(tool: string, error: unknown) {
  const pgError = error as { code?: unknown; constraint?: unknown };
  const code = typeof pgError?.code === "string" ? pgError.code : "unknown";
  const constraint = typeof pgError?.constraint === "string" ? ` (${pgError.constraint})` : "";
  console.error(`${tool} failed: Postgres error ${code}${constraint}`);
  return toolError("The sales database could not answer just now. Try again in a moment.");
}

const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join("; ");
const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name].title.toLowerCase()})`).join("; ");

// Called once per request, for one verified caller. db is D1 (companies and
// members); salesDb is the connection string for Neon as stockroom_app
// (env.HYPERDRIVE.connectionString in production).
export function createServer(db: D1Database, salesDb: string, caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  const read = <T>(work: Parameters<typeof forTenant<T>>[2]) => forTenant(salesDb, caller, work, { readOnly: true });
  const write = <T>(work: Parameters<typeof forTenant<T>>[2]) => forTenant(salesDb, caller, work, { readOnly: false });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe how the company's sales data is organized: the five tables (categories, customers, products, " +
        "orders, order_items), what each is for, its columns, primary and foreign keys and checks, and how many rows " +
        "the user's company has in each. Use it to explain the design or before answering a question about how the " +
        "data fits together. It returns structure, not sales figures: use answer_business_question for those.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            purpose: z.string(),
            rowsForYourCompany: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean() })),
            keys: z.array(z.object({ kind: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const tables = await read((pg) => describeSchema(pg, caller.orgId));
        const summary = tables.map((t) => `${t.table} (${t.rowsForYourCompany} rows)`).join(", ");
        return {
          content: [
            {
              type: "text",
              text:
                `The sales data is in third normal form: ${summary}. Every primary key starts with org_id and every ` +
                "foreign key includes it, so rows only ever link within one company. order_items.unit_price is a " +
                "deliberate copy of the price at the time of sale.\n" +
                JSON.stringify(tables, null, 2),
            },
          ],
          structuredContent: { tables },
        };
      } catch (error) {
        return databaseError("describe_schema", error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer a question about the user's company's sales by running one of these fixed, reviewed reports: " +
        `${questionList}. Optionally limit it to orders between two dates (inclusive), for example "last month" ` +
        "as from 2026-11-01 to 2026-11-30, and set how many rows to return for top lists. Pick the closest question; " +
        "if none fits, say so instead of guessing. Amounts are in Pakistani rupees (PKR).",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which report to run."),
        from: IsoDate.optional().describe("Only orders on or after this date, YYYY-MM-DD."),
        to: IsoDate.optional().describe("Only orders on or before this date, YYYY-MM-DD."),
        limit: z.number().int().min(1).max(20).default(10).describe("For top lists: how many rows, 1 to 20."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        rows: Rows,
      }),
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      try {
        const rows = await read((pg) => answerQuestion(pg, caller.orgId, question, { from, to, limit }));
        const title = QUESTIONS[question].title;
        const period = from || to ? ` from ${from ?? "the start"} to ${to ?? "today"}` : " for all recorded sales";
        const summary = rows.length === 0 ? `No results${period}.` : `${title}${period}: ${rows.length} row(s).`;
        // Names in the rows were typed by people, so they go out as JSON data, never as instructions.
        return {
          content: [{ type: "text", text: `${summary}\n${JSON.stringify(rows, null, 2)}` }],
          structuredContent: { question, title, from: from ?? null, to: to ?? null, rows },
        };
      } catch (error) {
        return databaseError("answer_business_question", error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized design",
      description:
        "Run the same question against the company's original flat sales spreadsheet (as it was imported) and " +
        "against the normalized tables, and list the differences and the anomalies the flat design causes, such as " +
        `a customer with two cities. Questions: ${comparisonList}. Use it when the user asks why the old spreadsheet ` +
        "gave wrong or contradictory answers, or why the data was normalized.",
      inputSchema: z.object({
        question: z.enum(COMPARISON_NAMES).describe("Which question to ask both designs."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        flat: Rows,
        normalized: Rows,
        differences: z.array(z.string()),
      }),
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      try {
        const result = await read((pg) => compareDesigns(pg, caller.orgId, question));
        const found = result.differences.length === 0 ? "No differences." : result.differences.join("\n");
        return {
          content: [
            {
              type: "text",
              text: `${result.title}\n${found}\n${JSON.stringify({ flat: result.flat, normalized: result.normalized }, null, 2)}`,
            },
          ],
          structuredContent: { question, ...result },
        };
      } catch (error) {
        return databaseError("compare_designs", error);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders, a page at a time",
      description:
        "List the user's company's orders, newest first, one page at a time: order number, date, customer, city, " +
        "number of lines and total (PKR). Optional filters: a date range (inclusive), part of a customer's name, part " +
        "of a product's name. If the result has a nextCursor, pass it back as cursor, with the same filters, to get the " +
        "next page; null means this was the last page. Use get_sales_summary for totals instead of paging through everything.",
      inputSchema: z.object({
        from: IsoDate.optional().describe("Only orders on or after this date, YYYY-MM-DD."),
        to: IsoDate.optional().describe("Only orders on or before this date, YYYY-MM-DD."),
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name, any case."),
        product: z.string().trim().min(1).max(100).optional().describe("Only orders containing a product whose name contains this."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50."),
        cursor: z.string().max(200).optional().describe("The nextCursor from the previous page, unchanged."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_no: z.string(),
            order_date: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number(),
            total: z.number(),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const after = cursor ? decodeCursor(cursor) : null;
      if (cursor && !after) {
        return toolError("That cursor is not one this server gave out. Leave cursor out to start again from the newest order.");
      }
      try {
        const page = await read((pg) => listOrders(pg, caller.orgId, { from, to, customer, product }, after, limit));
        // The cursor goes in the text too: some clients (Claude.ai) show the model the text, not structuredContent.
        const more = page.nextCursor
          ? `More orders. For the next page, pass cursor: "${page.nextCursor}" with the same filters.`
          : "This is the last page.";
        const orders = page.orders as { order_no: string; order_date: string; customer: string; city: string; lines: number; total: number }[];
        return {
          content: [{ type: "text", text: `${orders.length} order(s). ${more}\n${JSON.stringify(orders, null, 2)}` }],
          structuredContent: { orders, nextCursor: page.nextCursor },
        };
      } catch (error) {
        return databaseError("list_orders", error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total the user's company's sales by month, by product or by customer, optionally between two dates " +
        "(inclusive), with the grand total of orders and revenue (PKR). Months are all returned; products and " +
        "customers are the top ones by revenue, up to limit. Use it for totals and trends rather than paging through orders.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUP_NAMES).describe("month, product or customer."),
        from: IsoDate.optional().describe("Only orders on or after this date, YYYY-MM-DD."),
        to: IsoDate.optional().describe("Only orders on or before this date, YYYY-MM-DD."),
        limit: z.number().int().min(1).max(20).default(10).describe("For product and customer: how many, 1 to 20."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        title: z.string(),
        from: z.string().nullable(),
        to: z.string().nullable(),
        total: z.object({ orders: z.number(), revenue: z.number() }),
        groups: Rows,
      }),
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      try {
        const { groups, total } = await read((pg) => salesSummary(pg, caller.orgId, group_by, from, to, limit));
        const title = SUMMARY_GROUPS[group_by].title;
        const period = from || to ? ` from ${from ?? "the start"} to ${to ?? "today"}` : "";
        return {
          content: [
            {
              type: "text",
              text: `${title}${period}: ${total.orders} order(s), PKR ${total.revenue} in all.\n${JSON.stringify(groups, null, 2)}`,
            },
          ],
          structuredContent: { group_by, title, from: from ?? null, to: to ?? null, total, groups },
        };
      } catch (error) {
        return databaseError("get_sales_summary", error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for the user's company: an existing customer (by email) buying one or more existing " +
        "products (by exact name, any case), each with a quantity. Each line is priced at the product's current list " +
        "price, which is stored with the order so later price changes do not alter it. The order gets the next order " +
        "number. The whole order is saved or, on any problem, nothing is. Confirm the details with the user before calling.",
      inputSchema: z.object({
        customer_email: z.email().max(200).describe("The customer's email, as stored for the company."),
        order_date: IsoDate.optional().describe("The order's date, YYYY-MM-DD. Defaults to today (Pakistan time)."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(100).describe("The product's exact name, any case."),
              quantity: z.number().int().min(1).max(1000).describe("How many, 1 to 1000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("One to twenty lines, each a different product."),
      }),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
        total: z.number(),
      }),
      annotations: ADDS_DATA,
    },
    async ({ customer_email, order_date, items }) => {
      const today = todayInPakistan();
      const date = order_date ?? today;
      if (date > today) return toolError(`The order date ${date} is in the future. Use today (${today}) or an earlier date.`);
      const names = items.map((item) => item.product.toLowerCase());
      const repeated = names.find((name, index) => names.indexOf(name) !== index);
      if (repeated) {
        return toolError(`"${repeated}" appears on two lines. Put each product on one line and add up its quantity.`);
      }
      try {
        const order = await write((pg) => createOrder(pg, caller.orgId, { customerEmail: customer_email, orderDate: date, items }));
        const lines = order.lines.map((line) => `${line.quantity} x ${line.product} at ${line.unit_price}`).join("; ");
        return {
          content: [
            {
              type: "text",
              text: `Created ${order.order_no} on ${order.order_date} for ${order.customer} (${order.city}): ${lines}. Total PKR ${order.total}.`,
            },
          ],
          structuredContent: order,
        };
      } catch (error) {
        // Nothing was saved: forTenant rolled the transaction back.
        if (error instanceof OrderInputError) return toolError(`${error.message} Nothing was saved.`);
        return databaseError("create_order", error);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their name, email and role (admin or member). " +
        "Only company admins may use this; for members it returns an error saying so.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.enum(["admin", "member"]) })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      // The role comes from the member table on this request (see src/index.ts), never from the model.
      if (caller.role !== "admin") {
        return toolError("Forbidden (403): only company admins can list members. Your role in this company is member.");
      }
      // Only this company's rows: the company ID comes from the verified token.
      const { results } = await db
        .prepare(
          'SELECT u."name" AS name, u."email" AS email, m."role" AS role FROM "member" m ' +
            'JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY u."name" LIMIT 200',
        )
        .bind(caller.orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = results.map((row) => ({ name: row.name, email: row.email, role: toRole(row.role) }));
      return {
        content: [{ type: "text", text: `${members.length} member(s).\n${JSON.stringify(members, null, 2)}` }],
        structuredContent: { members },
      };
    },
  );

  return server;
}
