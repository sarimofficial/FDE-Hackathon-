// Step 08, prompt 5: search by meaning that cites or abstains.
//
// The demo company has the standard policies and embedded product descriptions,
// loaded by test/global-setup.ts with the test embedder (test-lexicon-v2). These
// tests check the wiring: the company, the citation fields, the threshold, the
// abstain path and the model check. How GOOD the search is, is measured by the
// question set (npm run eval:retrieval) with the real model.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, inject, it } from "vitest";
import { type Embedder, testEmbedder } from "../src/embeddings";
import { ABSTAIN_MESSAGE, NO_POLICIES_MESSAGE, THRESHOLDS } from "../src/policies";
import { TEST_MODEL } from "../src/retrieval/lexicon";
import { createServer } from "../src/server";
import { contextFor, testServices } from "./context";

const DATABASE_URL = inject("testDatabaseUrl");

type Passage = { document: string; title: string; line: number; text: string; similarity: number };
type Product = { name: string; category: string; list_price: number; description: string; similarity: number };
type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

function as(orgId: string, embedder: Embedder = testEmbedder) {
  const caller = contextFor({ userId: `user-of-${orgId}`, orgId, role: "member" });
  const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, caller, { ...testServices(), embedder }), { route: "/mcp" });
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

const demo = as("demo");

describe("search_sales_policy", () => {
  it("returns the company's rule with document, title, line and similarity, best first", async () => {
    const result = await demo("search_sales_policy", { question: "How much off can a new customer get on their first order?" });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    const { passages, abstained, model, threshold } = result.structuredContent as { passages: Passage[]; abstained: boolean; model: string; threshold: number };
    expect(abstained).toBe(false);
    expect(model).toBe(TEST_MODEL);
    expect(threshold).toBe(THRESHOLDS[TEST_MODEL]!.policies);
    expect(passages[0]).toMatchObject({ document: "discounts", title: "Discount policy", line: 2 });
    expect(passages[0]!.text).toContain("at most 10% off");
    expect(passages.length).toBeLessThanOrEqual(3);
    // Best first, and every passage returned clears the threshold.
    expect(passages.map((p) => p.similarity)).toEqual([...passages.map((p) => p.similarity)].sort((a, b) => b - a));
    for (const passage of passages) expect(passage.similarity).toBeGreaterThanOrEqual(threshold);
    // The text tells the model how to cite.
    expect(result.content[0]!.text).toContain("line <N>");
  });

  it("finds a rule asked in other words (synonyms, not the same words)", async () => {
    const result = await demo("search_sales_policy", { question: "Can a buyer send back a box after breaking the seal?" });
    const passages = (result.structuredContent as { passages: Passage[] }).passages;
    expect(passages.slice(0, 3).map((p) => `${p.document}:${p.line}`)).toContain("returns:2");
  });

  it("abstains, with no passages, when the policies do not cover the question", async () => {
    for (const question of ["Who won the cricket match yesterday?", "What time does the warehouse open on Sunday?"]) {
      const result = await demo("search_sales_policy", { question });
      expect(result.isError, question).toBeFalsy();
      const content = result.structuredContent as { passages: Passage[]; abstained: boolean; message: string };
      expect(content, question).toMatchObject({ passages: [], abstained: true, message: ABSTAIN_MESSAGE });
      expect(result.content[0]!.text).toContain("do not answer it");
    }
  });

  it("a company with no policies abstains and says none are loaded, never borrowing another's", async () => {
    const result = await as("company-with-no-policies")("search_sales_policy", { question: "What is the maximum discount for a new customer?" });
    expect(result.structuredContent).toMatchObject({ passages: [], abstained: true, message: NO_POLICIES_MESSAGE });
    expect(JSON.stringify(result)).not.toContain("99 percent");
  });

  it("refuses to compare a question with passages from another model", async () => {
    // Same numbers as the test lexicon, but claiming to be another model: the stored
    // passages say test-lexicon-v2, so they must not be compared.
    const otherModel: Embedder = { model: "some-other-model", embed: testEmbedder.embed };
    const result = await as("demo", otherModel)("search_sales_policy", { question: "What is the maximum discount?" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("embedded with test-lexicon-v2");
    expect(result.content[0]!.text).toContain("some-other-model");
  });

  it("reports a failing embedding model as a recoverable error, without details", async () => {
    const broken: Embedder = { model: TEST_MODEL, embed: async () => { throw new Error("upstream 500 with secret details"); } };
    const result = await as("demo", broken)("search_sales_policy", { question: "What is the maximum discount?" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toContain("secret details");
  });

  it("rejects a question that is too short or too long", async () => {
    expect((await demo("search_sales_policy", { question: "hi" })).isError).toBe(true);
    expect((await demo("search_sales_policy", { question: "x".repeat(501) })).isError).toBe(true);
  });
});

describe("find_products", () => {
  it("finds products by what they are for, with price and description", async () => {
    const result = await demo("find_products", { description: "something for making chai" });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    const products = (result.structuredContent as { products: Product[] }).products;
    expect(products[0]).toMatchObject({ name: "Black Tea 900g", category: expect.any(String) });
    expect(products[0]!.list_price).toBeGreaterThan(0);
    expect(products[0]!.description).toContain("chai");
  });

  it("respects limit, and returns only matches above the threshold", async () => {
    const result = await demo("find_products", { description: "spice for curry colour", limit: 1 });
    const products = (result.structuredContent as { products: Product[] }).products;
    expect(products).toHaveLength(1);
    expect(["Turmeric 500g", "Red Chilli Powder 500g"]).toContain(products[0]!.name);
  });

  it("abstains when nothing fits", async () => {
    const result = await demo("find_products", { description: "car tyres and brake pads" });
    expect(result.structuredContent).toMatchObject({ products: [], abstained: true });
  });

  it("refuses to compare across models", async () => {
    const otherModel: Embedder = { model: "some-other-model", embed: testEmbedder.embed };
    const result = await as("demo", otherModel)("find_products", { description: "flour for rotis" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("product descriptions were embedded with test-lexicon-v2");
  });
});
