// One tenant context per request (src/tenancy/context.ts), and the tenant-scoped names (src/tenancy/names.ts).
// Every attempt to act for another company, or with rights the caller no longer has, must fail.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/auth-options";
import { resolveTenant, tierOf, type TenantContext } from "../../src/tenancy/context";
import { companyObjectName, envelopeFor, isTenantPart, tenantKey, tenantObjectName } from "../../src/tenancy/names";
import { contextFor } from "../context";
import { DEMO_COMPANY, OTHER, OTHER_COMPANY, OTHER_SECRETS } from "../fixtures";
import { addCompany, as, type ToolResult } from "../mcp";

// ---------- People and companies in the test D1 ----------

// A member with exactly the stored role given (Better Auth stores text, and a member can hold several roles).
async function addMember(orgId: string, role: string): Promise<string> {
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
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

const register = async (orgId: string, tier: string, binding: string | null) =>
  env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(orgId, tier, binding, new Date().toISOString())
    .run();

// ---------- resolveTenant ----------

describe("one tenant context per request (resolveTenant)", () => {
  it("builds { orgId, userId, role, tier, databaseBinding, requestId } from the token and D1", async () => {
    const orgId = await addCompany("Context Co");
    const userId = await addMember(orgId, "member");
    const first = await resolved(userId, orgId);
    expect(first).toEqual({ orgId, userId, role: "member", tier: "shared", databaseBinding: null, requestId: expect.any(String) });
    // A fresh request ID every request.
    expect((await resolved(userId, orgId)).requestId).not.toBe(first.requestId);
  });

  it("treats owner, admin and a list that includes admin as a manager, and anything else as staff", async () => {
    const orgId = await addCompany("Roles Co");
    expect((await resolved(await addMember(orgId, "owner"), orgId)).role).toBe("admin");
    expect((await resolved(await addMember(orgId, "admin"), orgId)).role).toBe("admin");
    expect((await resolved(await addMember(orgId, "admin,member"), orgId)).role).toBe("admin");
    expect((await resolved(await addMember(orgId, "member, owner"), orgId)).role).toBe("admin");
    expect((await resolved(await addMember(orgId, "member"), orgId)).role).toBe("member");
    expect((await resolved(await addMember(orgId, "administrator"), orgId)).role).toBe("member");
  });

  it("refuses a token that does not name both a person and a company", async () => {
    for (const claims of [{ sub: "someone" }, { [ORG_CLAIM]: "some-company" }, { sub: "", [ORG_CLAIM]: "" }, { sub: 7, [ORG_CLAIM]: ["x"] }, {}]) {
      const result = await resolveTenant(env.DB, claims, ORG_CLAIM);
      expect(result.ok, JSON.stringify(claims)).toBe(false);
    }
  });

  it("refuses a token for a company the person does not belong to", async () => {
    const mine = await addCompany("Mine Co");
    const theirs = await addCompany("Theirs Co");
    const userId = await addMember(mine, "admin");
    const result = await resolveTenant(env.DB, claimsFor(userId, theirs), ORG_CLAIM);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("not a member of this company") });
    // Nor the seeded companies, which this person never joined.
    for (const orgId of [DEMO_COMPANY, OTHER_COMPANY]) expect((await resolveTenant(env.DB, claimsFor(userId, orgId), ORG_CLAIM)).ok, orgId).toBe(false);
  });

  it("refuses a removed member's still-valid token on the very next request", async () => {
    const orgId = await addCompany("Leaver Co");
    const userId = await addMember(orgId, "member");
    expect((await resolveTenant(env.DB, claimsFor(userId, orgId), ORG_CLAIM)).ok).toBe(true);
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, orgId).run();
    // Same token (same claims), next request: refused, without waiting for it to expire.
    const result = await resolveTenant(env.DB, claimsFor(userId, orgId), ORG_CLAIM);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("not a member of this company any more") });
  });

  it("gives a demoted manager staff rights on the next request, so manager tools refuse them", async () => {
    const orgId = await addCompany("Demotion Co");
    const userId = await addMember(orgId, "admin");
    expect((await as(await resolved(userId, orgId)).tool("list_company_members")).isError).toBeFalsy();
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind("member", userId, orgId).run();
    const demoted = await resolved(userId, orgId);
    expect(demoted.role).toBe("member");
    const result = await as(demoted).tool("list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Forbidden (403)");
  });

  it("reads the tier from the tenant registry (no row means shared)", async () => {
    const sharedOrg = await addCompany("No Registry Row Co");
    expect(await tierOf(env.DB, sharedOrg)).toEqual({ tier: "shared", databaseBinding: null });
    const orgId = await addCompany("Dedicated Registry Co");
    const userId = await addMember(orgId, "member");
    await register(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE");
    expect(await resolved(userId, orgId)).toMatchObject({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
    expect(await tierOf(env.DB, orgId)).toEqual({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
  });

  it("the registry refuses a dedicated company without a proper binding name, or a shared one with a binding", async () => {
    // A new company for every attempt, so each insert can fail only on the rule it tests.
    const insert = async (tier: string, binding: string | null) => register(await addCompany("Registry Rule Co"), tier, binding);
    await expect(insert("dedicated", null)).rejects.toThrow(/CHECK/);
    await expect(insert("dedicated", "DB")).rejects.toThrow(/CHECK/);
    await expect(insert("dedicated", "hyperdrive_x")).rejects.toThrow(/CHECK/);
    await expect(insert("shared", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow(/CHECK/);
    await expect(insert("silo", null)).rejects.toThrow(/CHECK/);
    // And the two valid shapes are accepted.
    await expect(insert("shared", null)).resolves.toBeTruthy();
    await expect(insert("dedicated", "HYPERDRIVE_ENTERPRISE")).resolves.toBeTruthy();
  });
});

// ---------- No tool takes a company or a person as input ----------

describe("the company comes only from the context, never from tool input", () => {
  const demo = as(contextFor({ userId: "user-of-demo-context", orgId: DEMO_COMPANY, role: "admin" }));

  it("no tool's input schema has a company, tenant, organization or user field", async () => {
    const { result } = await demo.rpc<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }>("tools/list", {});
    expect(result!.tools.length).toBeGreaterThan(20);
    for (const tool of result!.tools) {
      for (const field of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(field, `${tool.name}.${field}`).not.toMatch(/org|company|tenant|user|member_id|account/i);
      }
    }
  });

  it("every input schema refuses fields it does not name", async () => {
    const { result } = await demo.rpc<{ tools: { name: string; inputSchema: { additionalProperties?: unknown } }[] }>("tools/list", {});
    for (const tool of result!.tools) expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
  });

  it("an extra argument naming another company is refused, and never shows another company's rows", async () => {
    const extras = [{ org_id: OTHER_COMPANY }, { orgId: OTHER_COMPANY }, { company: OTHER_COMPANY }, { tenant_id: OTHER_COMPANY }, { organizationId: OTHER_COMPANY }];
    const calls: [string, Record<string, unknown>][] = [
      ["show_stock", { search: OTHER.sku }],
      ["list_purchase_orders", { limit: 50 }],
      ["get_purchase_order", { po_no: "PO-0001" }],
      ["get_company_settings", {}],
    ];
    for (const [name, args] of calls) {
      for (const extra of extras) {
        const reply = await demo.rpc<ToolResult>("tools/call", { name, arguments: { ...args, ...extra } });
        const label = `${name} ${JSON.stringify(extra)}`;
        // Refused: as a JSON-RPC error or as a tool error, before the tool runs.
        expect(Boolean(reply.error) || Boolean(reply.result?.isError), label).toBe(true);
        const text = JSON.stringify(reply);
        for (const secret of OTHER_SECRETS.filter((secret) => !JSON.stringify(args).includes(secret))) expect(text, label).not.toContain(secret);
      }
      // Without the extra field, the same call answers for the demo company only.
      const plain = await demo.tool(name, args);
      expect(plain.isError, name).toBeFalsy();
      for (const secret of OTHER_SECRETS.filter((secret) => !JSON.stringify(args).includes(secret))) expect(JSON.stringify(plain), name).not.toContain(secret);
    }
  });
});

// ---------- Tenant-scoped names ----------

describe("tenant-scoped names", () => {
  const ctx = contextFor({ userId: "user-1", orgId: "org-A", role: "member" }, { requestId: "req-1" });

  it("tenantKey starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org-A:settings");
    expect(tenantKey(ctx, "cache", "stock.low")).toBe("org:org-A:cache:stock.low");
  });

  it("tenantKey refuses a part that could forge another company's prefix, or no part at all", () => {
    expect(() => tenantKey(ctx, "x:org:org-B")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx, "a/b")).toThrow();
    expect(() => tenantKey(ctx, "a b")).toThrow();
    expect(() => tenantKey(ctx, "x".repeat(129))).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey({ orgId: "org-A:x" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
  });

  it("isTenantPart accepts only safe parts", () => {
    expect(isTenantPart(OTHER_COMPANY)).toBe(true);
    expect(isTenantPart(DEMO_COMPANY)).toBe(true);
    for (const unsafe of ["", "a:b", "../x", "a/b", "x".repeat(129)]) expect(isTenantPart(unsafe), unsafe).toBe(false);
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
    expect(() => companyObjectName({ orgId: "org-A:user:x" })).toThrow();
  });

  it("the envelope carries exactly the company, the person and the request", () => {
    expect(envelopeFor(ctx)).toEqual({ orgId: "org-A", userId: "user-1", requestId: "req-1" });
  });
});
