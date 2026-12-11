// Step 07, prompt 3: one tenant context per request, and the tenant-scoped helpers.
// Every attempt to act for another company, or with rights the caller no longer has,
// must fail. (The cross-tenant suite for two tiers comes with the tenant router.)
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, inject, it } from "vitest";
import { ORG_CLAIM } from "../../src/auth-options";
import type { Role } from "../../src/identity";
import { createServer } from "../../src/server";
import { resolveTenant, type TenantContext } from "../../src/tenancy/context";
import { companyObjectName, envelopeFor, tenantKey, tenantObjectName } from "../../src/tenancy/names";
import { contextFor, testServices } from "../context";

const DATABASE_URL = inject("testDatabaseUrl");
const DEMO = "demo";
const OTHER_COMPANY = "test-other-company";

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

// ---------- People and companies in the test D1 ----------

async function addCompany(): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(id, "Tenancy Test Company", `tenancy-${id}`, new Date().toISOString())
    .run();
  return id;
}

async function addMember(orgId: string, role: Role | "owner" | "admin,member"): Promise<string> {
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)',
  )
    .bind(userId, "Tenancy Person", `${userId}@example.com`, now, now)
    .run();
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, now)
    .run();
  return userId;
}

// What the verified token says: the person (sub) and the company they picked.
const claimsFor = (userId: string, orgId: string) => ({ sub: userId, [ORG_CLAIM]: orgId });

async function resolved(userId: string, orgId: string): Promise<TenantContext> {
  const result = await resolveTenant(env.DB, claimsFor(userId, orgId), ORG_CLAIM);
  if (!result.ok) throw new Error(`expected a context, got: ${result.message}`);
  return result.context;
}

// ---------- Calling the tools with a context, as src/index.ts does ----------

function as(context: TenantContext) {
  const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, context, testServices()), { route: "/mcp" });
  async function rpc<T>(method: string, params: unknown): Promise<T> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    const body = await response.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return (JSON.parse(json) as { result: T }).result;
  }
  return {
    rpc,
    tool: (name: string, args: Record<string, unknown>) => rpc<ToolResult>("tools/call", { name, arguments: args }),
  };
}

// ---------- resolveTenant ----------

describe("one tenant context per request (resolveTenant)", () => {
  it("builds { orgId, userId, role, tier, requestId } from the token and D1", async () => {
    const orgId = await addCompany();
    const userId = await addMember(orgId, "member");
    const first = await resolved(userId, orgId);
    expect(first).toEqual({ orgId, userId, role: "member", tier: "shared", databaseBinding: null, requestId: expect.any(String) });
    // A fresh request ID every request.
    expect((await resolved(userId, orgId)).requestId).not.toBe(first.requestId);
  });

  it("treats owner and a list that includes admin as admin", async () => {
    const orgId = await addCompany();
    expect((await resolved(await addMember(orgId, "owner"), orgId)).role).toBe("admin");
    expect((await resolved(await addMember(orgId, "admin,member"), orgId)).role).toBe("admin");
  });

  it("refuses a token that does not name both a person and a company", async () => {
    for (const claims of [{ sub: "someone" }, { [ORG_CLAIM]: "some-company" }, { sub: "", [ORG_CLAIM]: "" }, {}]) {
      const result = await resolveTenant(env.DB, claims, ORG_CLAIM);
      expect(result.ok).toBe(false);
    }
  });

  it("refuses a token for a company the person does not belong to", async () => {
    const mine = await addCompany();
    const theirs = await addCompany();
    const userId = await addMember(mine, "admin");
    const result = await resolveTenant(env.DB, claimsFor(userId, theirs), ORG_CLAIM);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("not a member of this company") });
  });

  it("refuses a removed member's still-valid token on the very next request", async () => {
    const orgId = await addCompany();
    const userId = await addMember(orgId, "member");
    expect((await resolveTenant(env.DB, claimsFor(userId, orgId), ORG_CLAIM)).ok).toBe(true);
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, orgId).run();
    // Same token (same claims), next request: refused, without waiting for it to expire.
    const result = await resolveTenant(env.DB, claimsFor(userId, orgId), ORG_CLAIM);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("not a member of this company any more") });
  });

  it("gives a demoted admin member rights on the next request, so admin tools refuse them", async () => {
    const orgId = await addCompany();
    const userId = await addMember(orgId, "admin");
    expect((await as(await resolved(userId, orgId)).tool("list_company_members", {})).isError).toBeFalsy();
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
      .bind("member", userId, orgId)
      .run();
    const demoted = await resolved(userId, orgId);
    expect(demoted.role).toBe("member");
    const result = await as(demoted).tool("list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
  });

  it("reads the tier from the tenant registry", async () => {
    const orgId = await addCompany();
    const userId = await addMember(orgId, "member");
    await env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", new Date().toISOString())
      .run();
    const context = await resolved(userId, orgId);
    expect(context.tier).toBe("dedicated");
    expect(context.databaseBinding).toBe("HYPERDRIVE_ENTERPRISE");
  });

  it("the registry refuses a dedicated company without a proper binding name, or a shared one with a binding", async () => {
    // A new company for every attempt, so each insert can fail only on the rule it tests.
    const insert = async (tier: string, binding: string | null) =>
      env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
        .bind(await addCompany(), tier, binding, new Date().toISOString())
        .run();
    await expect(insert("dedicated", null)).rejects.toThrow(/CHECK/);
    await expect(insert("dedicated", "DB")).rejects.toThrow(/CHECK/);
    await expect(insert("shared", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow(/CHECK/);
    await expect(insert("silo", null)).rejects.toThrow(/CHECK/);
    // And the two valid shapes are accepted.
    await expect(insert("shared", null)).resolves.toBeTruthy();
    await expect(insert("dedicated", "HYPERDRIVE_ENTERPRISE")).resolves.toBeTruthy();
  });
});

// ---------- No tool takes a company or a person as input ----------

describe("the company comes only from the context, never from tool input", () => {
  const demo = as(contextFor({ userId: "user-of-demo", orgId: DEMO, role: "admin" }));

  it("no tool's input schema has a company, tenant, organization or user field", async () => {
    const { tools } = await demo.rpc<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }>(
      "tools/list",
      {},
    );
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/org|company|tenant|user|member_id/i);
      }
    }
  });

  it("an extra argument naming another company changes nothing", async () => {
    for (const extra of [{ org_id: OTHER_COMPANY }, { orgId: OTHER_COMPANY }, { company: OTHER_COMPANY }, { tenant_id: OTHER_COMPANY }]) {
      const result = await demo.tool("list_orders", { limit: 50, ...extra });
      // Either the server refuses the unknown field, or ignores it: never another company's rows.
      const text = JSON.stringify(result);
      expect(text).not.toContain("OTHER-1");
      expect(text).not.toContain("Other Co Secret Customer");
      if (!result.isError) {
        const orders = result.structuredContent!.orders as { order_no: string }[];
        expect(orders.every((order) => order.order_no.startsWith("SO-"))).toBe(true);
      }
    }
  });

  it("a list_orders cursor made for one company is refused for another", async () => {
    const first = await demo.tool("list_orders", { limit: 5 });
    const cursor = (first.structuredContent as { nextCursor: string }).nextCursor;
    expect(cursor).toBeTruthy();
    // It works for the company it was made for...
    expect((await demo.tool("list_orders", { limit: 5, cursor })).isError).toBeFalsy();
    // ...and not for any other.
    const other = as(contextFor({ userId: "user-of-other", orgId: OTHER_COMPANY, role: "member" }));
    const result = await other.tool("list_orders", { limit: 5, cursor });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("for your company");
  });
});

// ---------- Tenant-scoped names ----------

describe("tenant-scoped names", () => {
  const ctx = contextFor({ userId: "user-1", orgId: "org-A", role: "member" }, { requestId: "req-1" });

  it("tenantKey starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org-A:settings");
    expect(tenantKey(ctx, "cache", "summary.month")).toBe("org:org-A:cache:summary.month");
  });

  it("tenantKey refuses a part that could forge another company's prefix, or no part at all", () => {
    expect(() => tenantKey(ctx, "x:org:org-B")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx, "a/b")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey({ orgId: "org-A:x" }, "settings")).toThrow();
  });

  it("two companies never share a key or an object name", () => {
    const other = { ...ctx, orgId: "org-B" };
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey(other, "settings"));
    expect(tenantObjectName(ctx)).not.toBe(tenantObjectName(other));
    expect(companyObjectName(ctx)).not.toBe(companyObjectName(other));
  });

  it("names Durable Objects by company and person", () => {
    expect(tenantObjectName(ctx)).toBe("org:org-A:user:user-1");
    expect(companyObjectName(ctx)).toBe("org:org-A");
    expect(() => tenantObjectName({ orgId: "org-A", userId: "u:1" })).toThrow();
  });

  it("the envelope carries exactly the company, the person and the request", () => {
    expect(envelopeFor(ctx)).toEqual({ orgId: "org-A", userId: "user-1", requestId: "req-1" });
  });
});
