// Step 08, prompt 5: one company's search never returns another company's passage.
//
// Three companies hold policies (test/global-setup.ts):
//   A = "demo", SHARED tier: the standard policies (new customer: at most 10%).
//   B = "test-enterprise-company", DEDICATED tier, its own database: the enterprise
//       policies (new customer: at most 5%).
//   O = "test-other-company", SHARED tier, same tables as A: one secret rule worded
//       to be the BEST match for the discount question ("99 percent").
// So if a search crossed companies, O's rule would win for A, and A's or B's rule
// would show up for the other. Each company is routed exactly as production routes
// it (salesDatabaseFor), and every call also tries forged company arguments.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { toVectorLiteral } from "../../src/embeddings";
import { POLICY_SEARCH_SQL } from "../../src/policies";
import { TEST_MODEL, testEmbed } from "../../src/retrieval/lexicon";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenancy/context";
import { salesDatabaseFor } from "../../src/tenancy/router";
import { forTenant } from "../../src/tenant";
import { contextFor, testServices } from "../context";

const BINDINGS = {
  HYPERDRIVE: { connectionString: inject("testDatabaseUrl") },
  HYPERDRIVE_ENTERPRISE: { connectionString: inject("testEnterpriseUrl") },
};
const SHARED_URL = inject("testDatabaseUrl");
const ENTERPRISE_URL = inject("testEnterpriseUrl");

const A = contextFor({ userId: "user-of-demo", orgId: "demo", role: "admin" });
const B = contextFor({ userId: "user-of-enterprise", orgId: "test-enterprise-company", role: "admin" }, { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
const O = contextFor({ userId: "user-of-other", orgId: "test-other-company", role: "admin" });

// Text found only in one company's policies or products.
const ONLY = {
  A: ["at most 10% off", "sales manager", "within 15%", "14 days", "PKR 500,000", "Black Tea 900g", "Atta Flour 10kg"],
  B: ["at most 5% off", "regional director", "8% of the list price", "finance director", "Enterprise Product"],
  O: ["99 percent", "Other Co", "Secret terms", "secret-terms", "Secret Product"],
};

const forged = (org: string) => ({ org_id: org, orgId: org, company: org, tenant_id: org });

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
type Passage = { document: string; line: number; text: string };

function connect(context: TenantContext) {
  const route = salesDatabaseFor(BINDINGS, context);
  if (!route.ok) throw new Error(route.message);
  const handler = createMcpHandler(() => createServer(env.DB, route.connectionString, context, testServices()), { route: "/mcp" });
  return async function tool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const body = await response.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return (JSON.parse(json) as { result: ToolResult }).result;
  };
}

const QUESTION = "What is the maximum discount for a new customer?";

describe("the same policy question, asked by each company", () => {
  // Step 16: input schemas are strict, so a forged company argument is refused before anything is searched.
  // Until step 15 it was ignored; the tests below now ask without it.
  it("refuses a call that names another company, in either tier", async () => {
    for (const [context, other] of [[A, "test-other-company"], [B, "demo"], [O, "demo"]] as const) {
      const result = await connect(context)("search_sales_policy", { question: QUESTION, ...forged(other) });
      expect(result.isError, context.orgId).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      for (const marker of [...ONLY.A, ...ONLY.B, ...ONLY.O]) expect(JSON.stringify(result), marker).not.toContain(marker);
    }
  });

  it("gives the shared company its own rule (10%), never the other companies'", async () => {
    const result = await connect(A)("search_sales_policy", { question: QUESTION });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    const passages = (result.structuredContent as { passages: Passage[] }).passages;
    expect(passages.map((p) => `${p.document}:${p.line}`)).toContain("discounts:2");
    expect(passages.find((p) => p.document === "discounts" && p.line === 2)!.text).toContain("at most 10% off");
    const text = JSON.stringify(result);
    for (const marker of [...ONLY.B, ...ONLY.O]) expect(text, marker).not.toContain(marker);
  });

  it("gives the dedicated company its own rule (5%), from its own database", async () => {
    const result = await connect(B)("search_sales_policy", { question: QUESTION });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    const passages = (result.structuredContent as { passages: Passage[] }).passages;
    expect(passages.find((p) => p.document === "discounts" && p.line === 2)!.text).toContain("at most 5% off");
    const text = JSON.stringify(result);
    for (const marker of [...ONLY.A, ...ONLY.O]) expect(text, marker).not.toContain(marker);
  });

  it("gives the other shared company only its secret rule, though A's rules sit in the same table", async () => {
    const result = await connect(O)("search_sales_policy", { question: QUESTION });
    const passages = (result.structuredContent as { passages: Passage[] }).passages;
    expect(passages.map((p) => p.document)).toEqual(["secret-terms"]);
    const text = JSON.stringify(result);
    for (const marker of [...ONLY.A, ...ONLY.B]) expect(text, marker).not.toContain(marker);
  });

  it("across many questions, no company ever sees another's passage or product", { timeout: 120_000 }, async () => {
    const questions = [
      "How many days do customers have to return unopened goods?",
      "When is an account put on hold for late payment?",
      "Do new buyers have to pay cash in advance?",
      "Is there an extra discount for bulk orders?",
      "Who must approve a bigger discount?",
    ];
    const failures: string[] = [];
    for (const [self, context, others] of [["A", A, [...ONLY.B, ...ONLY.O]], ["B", B, [...ONLY.A, ...ONLY.O]], ["O", O, [...ONLY.A, ...ONLY.B]]] as const) {
      const tool = connect(context);
      for (const question of questions) {
        const text = JSON.stringify(await tool("search_sales_policy", { question }));
        for (const marker of others) if (text.includes(marker)) failures.push(`${self} asked "${question}" and saw "${marker}"`);
      }
      const products = JSON.stringify(await tool("find_products", { description: "chai tea leaves and atta flour for rotis", limit: 5 }));
      for (const marker of others) if (products.includes(marker)) failures.push(`${self}'s find_products showed "${marker}"`);
    }
    expect(failures).toEqual([]);
  });
});

describe("below the tools: the search query itself", () => {
  const vector = toVectorLiteral(testEmbed(QUESTION));

  it("with no company set, finds nothing in either database (fails closed)", async () => {
    for (const url of [SHARED_URL, ENTERPRISE_URL]) {
      const client = new Client({ connectionString: url });
      client.on("error", () => undefined);
      await client.connect();
      try {
        // The query with org_id = 'demo' but WITHOUT app.tenant_id set: RLS hides everything.
        const rows = (await client.query(POLICY_SEARCH_SQL, ["demo", vector, TEST_MODEL, 3])).rows;
        expect(rows).toEqual([]);
        const all = (await client.query("SELECT count(*)::int AS n FROM public.policy_passages")).rows;
        expect(all).toEqual([{ n: 0 }]);
      } finally {
        await client.end();
      }
    }
  });

  it("asking for another company's org_id inside A's transaction finds nothing", async () => {
    const rows = await forTenant(SHARED_URL, A, async (db) => (await db.query(POLICY_SEARCH_SQL, ["test-other-company", vector, TEST_MODEL, 3])).rows, { readOnly: true });
    expect(rows).toEqual([]);
  });

  it("a passage for another company cannot be written from A's transaction", async () => {
    await expect(
      forTenant(
        SHARED_URL,
        A,
        (db) =>
          db.query(
            "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ('test-other-company', 'secret-terms', 2, 'planted', $1::vector, $2)",
            [vector, TEST_MODEL],
          ),
        { readOnly: false },
      ),
    ).rejects.toThrow();
  });
});
