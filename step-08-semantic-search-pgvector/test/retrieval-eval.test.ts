// Step 08, prompt 7: the retrieval question set, through the database.
//
// scripts/eval-retrieval.mjs measures retrieval in memory (what CI runs). This test
// asks the SAME twelve questions through the real search_sales_policy tool, so the
// whole path is measured too: the embedding, pgvector's <=>, the SQL, forced
// row-level security, the tenant router and the threshold. The standard set belongs
// to "demo" (shared tier); the enterprise set to "test-enterprise-company" (its own
// database), both loaded by test/global-setup.ts with the test embedder.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, inject, it } from "vitest";
import evalSet from "../evals/retrieval.json";
import { createServer } from "../src/server";
import type { TenantContext } from "../src/tenancy/context";
import { salesDatabaseFor } from "../src/tenancy/router";
import { contextFor, testServices } from "./context";

const BINDINGS = {
  HYPERDRIVE: { connectionString: inject("testDatabaseUrl") },
  HYPERDRIVE_ENTERPRISE: { connectionString: inject("testEnterpriseUrl") },
};

const COMPANY: Record<string, TenantContext> = {
  standard: contextFor({ userId: "user-of-demo", orgId: "demo", role: "member" }),
  enterprise: contextFor(
    { userId: "user-of-enterprise", orgId: "test-enterprise-company", role: "member" },
    { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
  ),
};

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
type Passage = { document: string; line: number };
type Question = { set: string; question: string; expect: "abstain" | { document: string; line: number } };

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

describe("the retrieval question set, through search_sales_policy", () => {
  it(
    "finds every expected rule in the top three and abstains on every off-topic question",
    { timeout: 120_000 },
    async () => {
      const questions = evalSet.questions as Question[];
      let found = 0;
      let abstained = 0;
      const misses: string[] = [];
      for (const q of questions) {
        const result = await connect(COMPANY[q.set]!)("search_sales_policy", { question: q.question });
        expect(result.isError, result.content[0]!.text).toBeFalsy();
        const { passages, abstained: didAbstain } = result.structuredContent as { passages: Passage[]; abstained: boolean };
        if (q.expect === "abstain") {
          if (didAbstain && passages.length === 0) abstained++;
          else misses.push(`[${q.set}] ${q.question}: expected abstain`);
        } else {
          const { document, line } = q.expect;
          if (passages.some((p) => p.document === document && p.line === line)) found++;
          else misses.push(`[${q.set}] ${q.question}: expected ${document}:${line}, got ${passages.map((p) => `${p.document}:${p.line}`).join(", ") || "abstained"}`);
        }
      }
      expect(misses).toEqual([]);
      expect(found).toBeGreaterThanOrEqual(evalSet.passMark.found);
      expect(abstained).toBeGreaterThanOrEqual(evalSet.passMark.abstained);
    },
  );
});
