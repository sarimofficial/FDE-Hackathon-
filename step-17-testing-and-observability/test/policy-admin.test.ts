// Step 08, prompt 6: add_policy_document, the admin-only write.
//
// Each test uses its own new company in the shared per-run database, so the demo
// company's policies (which other files search) are never changed, and a fourth
// company's same-named document proves a replace touches only the caller's company.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { type Embedder, testEmbedder } from "../src/embeddings";
import type { Role } from "../src/identity";
import { MAX_DOCUMENT_LENGTH } from "../src/retrieval/passages";
import { createServer } from "../src/server";
import { confirmedCall, contextFor, testServices } from "./context";

const DATABASE_URL = inject("testDatabaseUrl");
const OWNER_URL = inject("testOwnerUrl");

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

function as(orgId: string, role: Role, embedder: Embedder = testEmbedder) {
  const caller = contextFor({ userId: `user-${crypto.randomUUID()}`, orgId, role });
  const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, caller, { ...testServices(), embedder }), { route: "/mcp" });
  // Step 16: replacing a document asks the admin to type REPLACE first (src/confirm.ts, tested in
  // security.test.ts). These tests are about what the tool does once confirmed, so the helper answers.
  return (name: string, args: Record<string, unknown>) => confirmedCall((confirmedArgs) => tool(name, confirmedArgs), args);
  async function tool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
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
  }
}

// What is stored, seen past the policies (the owner has BYPASSRLS on Neon).
async function stored(orgId: string): Promise<{ document_id: string; title: string; line: number; content: string; embedding_model: string }[]> {
  const client = new Client({ connectionString: OWNER_URL });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (
      await client.query(
        `SELECT p.document_id, d.title, p.line, p.content, p.embedding_model
         FROM policy_passages p JOIN policy_documents d USING (org_id, document_id)
         WHERE p.org_id = $1 ORDER BY p.document_id, p.line`,
        [orgId],
      )
    ).rows;
  } finally {
    await client.end();
  }
}

const newCompany = () => `policy-admin-${crypto.randomUUID().slice(0, 8)}`;

const DELIVERY_V1 = "# Delivery policy\n1. Orders above PKR 20,000 are delivered free within the city.\n2. Orders placed before noon are dispatched the same day.\n3. Delivery outside the city costs PKR 1,500 per order.";
const DELIVERY_V2 = "# Delivery policy\n1. Orders above PKR 25,000 are delivered free within the city.\n2. Orders placed before 11 am are dispatched the same day.";

describe("add_policy_document", () => {
  it("is refused to a member, before anything is embedded or saved", async () => {
    const org = newCompany();
    let embedded = false;
    const watching: Embedder = { model: testEmbedder.model, embed: async (texts) => ((embedded = true), testEmbedder.embed(texts)) };
    const result = await as(org, "member", watching)("add_policy_document", { document_id: "delivery", text: DELIVERY_V1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Forbidden (403)");
    expect(embedded).toBe(false);
    expect(await stored(org)).toEqual([]);
  });

  it("lets an admin add a document, one passage per rule, searchable and cited at once", async () => {
    const org = newCompany();
    const admin = as(org, "admin");
    const result = await admin("add_policy_document", { document_id: "delivery", text: DELIVERY_V1 });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ document_id: "delivery", title: "Delivery policy", passages: 3, replaced: false, warning: null });
    const rows = await stored(org);
    expect(rows.map((row) => [row.line, row.embedding_model])).toEqual([
      [1, testEmbedder.model],
      [2, testEmbedder.model],
      [3, testEmbedder.model],
    ]);
    // A member of the same company can now find it.
    const search = await as(org, "member")("search_sales_policy", { question: "How much does delivery outside the city cost?" });
    const passages = (search.structuredContent as { passages: { title: string; line: number }[] }).passages;
    expect(passages[0]).toMatchObject({ title: "Delivery policy", line: 3 });
  });

  it("replaces the earlier version whole, and leaves the company's other documents alone", async () => {
    const org = newCompany();
    const admin = as(org, "admin");
    await admin("add_policy_document", { document_id: "delivery", text: DELIVERY_V1 });
    await admin("add_policy_document", { document_id: "returns", text: "# Returns policy\n1. Unopened goods may be returned within 10 days." });
    const again = await admin("add_policy_document", { document_id: "delivery", text: DELIVERY_V2 });
    expect(again.structuredContent).toMatchObject({ replaced: true, passages: 2 });
    const rows = await stored(org);
    // Old rule 3 is gone; rules 1 and 2 have the new wording; returns is untouched.
    expect(rows.map((row) => `${row.document_id}:${row.line}`)).toEqual(["delivery:1", "delivery:2", "returns:1"]);
    expect(rows[0]!.content).toContain("25,000");
    expect(JSON.stringify(rows)).not.toContain("20,000");
    // Same input again: same result (idempotent).
    await admin("add_policy_document", { document_id: "delivery", text: DELIVERY_V2 });
    expect(await stored(org)).toEqual(rows);
  });

  it("replaces only the caller's company's document with that id, never another company's", async () => {
    const mine = newCompany();
    const theirs = newCompany();
    await as(theirs, "admin")("add_policy_document", { document_id: "delivery", text: DELIVERY_V1 });
    const before = await stored(theirs);
    // Step 16: a call that names another company is refused outright (strict input schemas)...
    const forged = await as(mine, "admin")("add_policy_document", {
      document_id: "delivery",
      text: DELIVERY_V2,
      org_id: theirs,
      orgId: theirs,
      company: theirs,
    });
    expect(forged.isError).toBe(true);
    expect(await stored(theirs)).toEqual(before);
    expect(await stored(mine)).toEqual([]);
    // ...and the same call without those fields acts on the caller's own company only.
    const result = await as(mine, "admin")("add_policy_document", { document_id: "delivery", text: DELIVERY_V2 });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ replaced: false });
    expect(await stored(theirs)).toEqual(before);
    expect((await stored(mine)).map((row) => row.content)).toEqual(DELIVERY_V2.split("\n").slice(1).map((line) => line.slice(3)));
  });

  it("refuses a document that is too large, with a clear message, and saves nothing", async () => {
    const org = newCompany();
    const admin = as(org, "admin");
    const tooLong = `# Big\n${"1. x\n".repeat(1)}${"y".repeat(MAX_DOCUMENT_LENGTH)}`;
    const long = await admin("add_policy_document", { document_id: "big", text: tooLong });
    expect(long.isError).toBe(true);
    expect(long.content[0]!.text).toContain(`longer than ${MAX_DOCUMENT_LENGTH} characters`);
    const manyRules = `# Many\n${Array.from({ length: 31 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`;
    const many = await admin("add_policy_document", { document_id: "many", text: manyRules });
    expect(many.isError).toBe(true);
    expect(many.content[0]!.text).toContain("31 rules; the limit is 30");
    const longRule = await admin("add_policy_document", { document_id: "long-rule", text: `# Long\n1. ${"z".repeat(1001)}` });
    expect(longRule.content[0]!.text).toContain("longer than 1000 characters");
    expect(await stored(org)).toEqual([]);
  });

  it("refuses text with no numbered rules or no title, and a bad document id", async () => {
    const admin = as(newCompany(), "admin");
    expect((await admin("add_policy_document", { document_id: "notes", text: "# Notes\nJust a paragraph." })).content[0]!.text).toContain("No numbered rules");
    expect((await admin("add_policy_document", { document_id: "notes", text: "1. A rule with no title." })).content[0]!.text).toContain("needs a title");
    const titled = await admin("add_policy_document", { document_id: "notes", title: "Notes", text: "1. A rule with a title given." });
    expect(titled.structuredContent).toMatchObject({ title: "Notes", passages: 1 });
    for (const document_id of ["Discounts", "../other", "", "a".repeat(41), "has space"]) {
      expect((await admin("add_policy_document", { document_id, text: DELIVERY_V1 })).isError, document_id).toBe(true);
    }
  });

  it("keeps the old version when embedding fails", async () => {
    const org = newCompany();
    await as(org, "admin")("add_policy_document", { document_id: "delivery", text: DELIVERY_V1 });
    const before = await stored(org);
    const broken: Embedder = { model: testEmbedder.model, embed: async () => { throw new Error("upstream down"); } };
    const result = await as(org, "admin", broken)("add_policy_document", { document_id: "delivery", text: DELIVERY_V2 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Nothing was saved");
    expect(await stored(org)).toEqual(before);
  });

  it("warns when the company's other documents use another model", async () => {
    const org = newCompany();
    const otherModel: Embedder = { model: "some-older-model", embed: testEmbedder.embed };
    await as(org, "admin", otherModel)("add_policy_document", { document_id: "returns", text: "# Returns policy\n1. Unopened goods may be returned within 10 days." });
    const result = await as(org, "admin")("add_policy_document", { document_id: "delivery", text: DELIVERY_V1 });
    expect((result.structuredContent as { warning: string }).warning).toContain("some-older-model");
  });
});
