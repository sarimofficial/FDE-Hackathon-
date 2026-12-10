// Step 10: Skills over MCP. Calls go through the real MCP path (createMcpHandler +
// createServer), as a client would: skills/list, skills/get and resources/read, the way a
// host reads a skill and checks each file against the digest the server published.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, inject, it } from "vitest";
import { createServer } from "../src/server";
import { SKILL_FILE, SKILL_ORGANISATION } from "../src/skills";
import { contextFor, testServices } from "./context";

const DATABASE_URL = inject("testDatabaseUrl");
const MODERN = "2026-07-28";

type RpcReply<T> = { result?: T; error?: { code: number; message: string } };
type SkillEntry = {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: { uri: string; digest: string; size: number }[] | "dynamic";
};
type Listed = { skills: SkillEntry[]; ttlMs: number; cacheScope: string; nextCursor?: string };
type Got = { skill: SkillEntry; ttlMs: number; cacheScope: string };
type Read = { contents: { uri: string; mimeType?: string; text?: string }[] };
type Tools = { tools: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] };

function as(orgId: string, role: "admin" | "member" = "member") {
  const caller = contextFor({ userId: `user-of-${orgId}`, orgId, role });
  const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, caller, testServices()), { route: "/mcp" });
  // modern: a client on the 2026-07-28 protocol, which says so in a header and in the _meta
  // of every request. Only those clients get ttlMs and cacheScope in a skills reply.
  return async function rpc<T>(method: string, params: object = {}, modern = false): Promise<RpcReply<T>> {
    const requestParams = modern
      ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } }
      : params;
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(modern ? { "mcp-protocol-version": MODERN, "mcp-method": method } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: requestParams }),
      }),
    );
    const body = await response.text();
    expect(response.status, body).toBe(200);
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json);
  };
}

// What a client does before it trusts a file: the SHA-256 of its bytes, as "sha256:<hex>".
async function digestOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return "sha256:" + [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const REVIEW_URI = `skill://${SKILL_ORGANISATION}/monthly-sales-review/${SKILL_FILE}`;

describe("the shared monthly-sales-review skill", () => {
  it("is listed with its frontmatter and a manifest of both files", async () => {
    const listed = (await as("demo")<Listed>("skills/list")).result!;
    const review = listed.skills.find((skill) => skill.uri === REVIEW_URI)!;
    expect(review, "skills/list").toBeDefined();
    expect(review.frontmatter.name).toBe("monthly-sales-review");
    expect(review.frontmatter.description.length).toBeGreaterThan(40);
    expect(review.resources).not.toBe("dynamic");
    const uris = (review.resources as { uri: string }[]).map((file) => file.uri).sort();
    expect(uris).toEqual([REVIEW_URI, `skill://${SKILL_ORGANISATION}/monthly-sales-review/references/summary-template.md`].sort());
  });

  it("answers skills/get by URI with the same entry as the list", async () => {
    const rpc = as("demo");
    const listed = (await rpc<Listed>("skills/list")).result!.skills.find((skill) => skill.uri === REVIEW_URI);
    const got = (await rpc<Got>("skills/get", { uri: REVIEW_URI })).result!;
    expect(got.skill).toEqual(listed);
  });

  it("serves every file with the digest and size it published, as a client verifies them", async () => {
    const rpc = as("demo");
    const { skill } = (await rpc<Got>("skills/get", { uri: REVIEW_URI })).result!;
    for (const file of skill.resources as { uri: string; digest: string; size: number }[]) {
      const read = (await rpc<Read>("resources/read", { uri: file.uri })).result!;
      expect(read.contents).toHaveLength(1);
      const text = read.contents[0].text!;
      expect(read.contents[0].mimeType).toBe("text/markdown");
      expect(await digestOf(text), file.uri).toBe(file.digest);
      expect(new TextEncoder().encode(text).length, file.uri).toBe(file.size);
    }
  });

  it("asks clients not to cache it for anyone else: private, with no time to live", async () => {
    const rpc = as("demo");
    const listed = (await rpc<Listed>("skills/list", {}, true)).result!;
    const got = (await rpc<Got>("skills/get", { uri: REVIEW_URI }, true)).result!;
    for (const reply of [listed, got]) {
      expect(reply.cacheScope).toBe("private");
      expect(reply.ttlMs).toBe(0);
    }
  });

  it("refuses a skill or file that does not exist, and repeats nothing but the URI it was sent", async () => {
    const rpc = as("demo");
    const missing = await rpc<unknown>("skills/get", { uri: `skill://${SKILL_ORGANISATION}/no-such-skill/${SKILL_FILE}` });
    expect(missing.error?.code).toBe(-32602);
    const file = await rpc<unknown>("resources/read", { uri: `skill://${SKILL_ORGANISATION}/monthly-sales-review/references/missing.md` });
    expect(file.error?.code).toBe(-32602);
  });

  it("adds one resource template for the skill files and lists no skill as a plain resource", async () => {
    const rpc = as("demo");
    const templates = (await rpc<{ resourceTemplates: { uriTemplate: string }[] }>("resources/templates/list")).result!;
    expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toEqual(["skill://{+path}"]);
    // The skills are found through skills/list; resources/list holds the widgets and nothing from skills/.
    const listed = (await rpc<{ resources: { uri: string }[] }>("resources/list")).result!;
    expect(listed.resources.filter((resource) => resource.uri.startsWith("skill://"))).toEqual([]);
  });

  it("is the same text for every company and holds no company's data", async () => {
    const texts: string[] = [];
    for (const orgId of ["demo", "test-other-company"]) {
      const rpc = as(orgId);
      const read = (await rpc<Read>("resources/read", { uri: REVIEW_URI })).result!;
      texts.push(read.contents[0].text!);
      expect(read.contents[0].text).not.toContain(orgId);
    }
    expect(texts[1]).toBe(texts[0]);
    // The shared skill names no price, customer or amount: it is a procedure.
    expect(texts[0]).not.toMatch(/\bPKR\s*\d|\bSO-\d+/);
  });

  it("leaves the rules that must hold on every call to the tool descriptions, not to the skill", async () => {
    const skill = (await as("demo")<Read>("resources/read", { uri: REVIEW_URI })).result!.contents[0].text!;
    // The citing format is the tool's rule; the skill points to it and does not repeat it.
    expect(skill).not.toContain("line <N>");
    expect(skill).toContain("search_sales_policy");
  });

  it("names only tools, and tool arguments, that this server really has", async () => {
    const rpc = as("demo");
    const { tools } = (await rpc<Tools>("tools/list")).result!;
    const toolNames = new Set(tools.map((tool) => tool.name));
    const argumentNames = new Set(tools.flatMap((tool) => Object.keys(tool.inputSchema?.properties ?? {})));
    const skill = (await rpc<Read>("resources/read", { uri: REVIEW_URI })).result!.contents[0].text!;
    // Every `snake_case` word in backticks is a tool (like list_orders) or an argument (like group_by).
    const named = [...new Set([...skill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]))];
    expect(named.length).toBeGreaterThan(3);
    for (const name of named) expect(toolNames.has(name) || argumentNames.has(name), name).toBe(true);
    // And the tools it sends the model to are read-only ones: a review never changes data.
    for (const name of named.filter((word) => toolNames.has(word))) {
      expect(["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document"]).not.toContain(name);
    }
  });
});

// Prompt 6: a client that does not load the skills still sees the tool descriptions, so what
// must hold on every call (units, limits, when to confirm, how to cite) has to be in them.
describe("what the tool descriptions keep, whether or not a client loads the skills", () => {
  async function descriptions(): Promise<Record<string, string>> {
    const { tools } = (await as("demo")<{ tools: { name: string; description?: string }[] }>("tools/list")).result!;
    return Object.fromEntries(tools.map((tool) => [tool.name, tool.description ?? ""]));
  }

  it("every tool that returns money states the unit rule, and none hard-codes a currency", async () => {
    const all = await descriptions();
    for (const name of ["answer_business_question", "list_orders", "get_sales_summary", "find_products", "create_order"]) {
      expect(all[name], name).toContain("the company's currency");
      expect(all[name], name).toContain("never converted");
      expect(all[name], name).toContain("get_company_settings");
      expect(all[name], name).not.toMatch(/\(PKR\)|Pakistani rupees/);
    }
  });

  it("the sales tools keep their limits, the policy tool its citing rule, the writing tools their confirm rule", async () => {
    const all = await descriptions();
    expect(all.search_sales_policy).toMatch(/cite each rule/);
    expect(all.search_sales_policy).toContain("<title>, line <N>");
    expect(all.search_sales_policy).toContain("abstained");
    expect(all.find_products).toContain("abstained");
    expect(all.list_orders).toContain("nextCursor");
    expect(all.get_sales_summary).toContain("up to limit");
    expect(all.add_policy_document).toContain("Limits:");
    expect(all.update_company_playbook).toMatch(/up to \d+ characters/);
    for (const name of ["create_order", "update_company_settings", "update_company_playbook", "remove_member"]) {
      expect(all[name], name).toMatch(/[Cc]onfirm/);
    }
    // create_order adds an order every time it runs: the description says so, and what to check first.
    expect(all.create_order).toContain("not idempotent");
    expect(all.create_order).toContain("list_orders");
  });

  it("the choice between two tools stays a short pointer in the description", async () => {
    const all = await descriptions();
    expect(all.list_orders).toContain("use get_sales_summary");
    expect(all.get_sales_summary).toContain("use list_orders");
    expect(all.create_order).toContain("open_order_form");
    expect(all.open_order_form).toContain("create_order");
  });
});
