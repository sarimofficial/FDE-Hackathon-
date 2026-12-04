import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDb } from "./db";
import { type Caller, toRole } from "./identity";
import {
  answerQuestion,
  COMPARISON_NAMES,
  COMPARISONS,
  compareDesigns,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
} from "./sales";

// Stockroom's sales assistant, step 05: read-only tools over the company's sales
// in Neon Postgres. Every tool:
// - runs only SQL written and reviewed in src/sales.ts (the model never sends SQL),
// - is scoped to the caller's company, which comes from the verified token,
// - connects as stockroom_app, a role that can only SELECT.

// A value in a row: text, a number, a yes/no or empty.
const Cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const Rows = z.array(z.record(z.string(), Cell));

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date like 2026-11-01 (YYYY-MM-DD)." })
  .refine((value) => !Number.isNaN(Date.parse(value)), { error: "Not a real date." });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// A recoverable error: the model reads the text and can try something else.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Database problems are logged in full but reported to the model in general terms,
// so table internals and connection details never reach a chat.
function databaseError(tool: string, error: unknown) {
  console.error(`${tool} failed:`, error instanceof Error ? error.message : error);
  return toolError("The sales database could not answer just now. Try again in a moment.");
}

const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].title.toLowerCase()})`).join("; ");
const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name].title.toLowerCase()})`).join("; ");

// Called once per request, for one verified caller. db is D1 (companies and
// members); databaseUrl reaches Neon as stockroom_app.
export function createServer(db: D1Database, databaseUrl: string, caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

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
        const tables = await withDb(databaseUrl, (pg) => describeSchema(pg, caller.orgId));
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
        const rows = await withDb(databaseUrl, (pg) => answerQuestion(pg, caller.orgId, question, { from, to, limit }));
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
        const result = await withDb(databaseUrl, (pg) => compareDesigns(pg, caller.orgId, question));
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
