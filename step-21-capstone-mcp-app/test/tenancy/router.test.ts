// The tenant router (src/tenancy/router.ts): the ONE place that turns a tenant context into an inventory database
// connection. This capstone runs every company on the shared tier (one HYPERDRIVE binding, shared tables under
// forced row-level security); the router still knows the dedicated tier, so a company the registry marks dedicated
// must fail closed rather than fall back to the shared database.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/auth-options";
import { resolveTenant } from "../../src/tenancy/context";
import { inventoryDatabaseFor } from "../../src/tenancy/router";
import { contextFor } from "../context";
import { DEMO_COMPANY, OTHER_COMPANY } from "../fixtures";
import { addCompany, addPerson } from "../mcp";

const shared = contextFor({ userId: "user-of-demo", orgId: DEMO_COMPANY, role: "member" });
const otherShared = contextFor({ userId: "user-of-other", orgId: OTHER_COMPANY, role: "member" });

describe("the tenant router", () => {
  // Stand-in bindings with recognisable strings; the real one is a Hyperdrive config.
  const bindings = {
    HYPERDRIVE: { connectionString: "postgresql://shared" },
    HYPERDRIVE_DEDICATED: { connectionString: "postgresql://dedicated" },
    HYPERDRIVE_EMPTY: { connectionString: "" },
    HYPERDRIVE_NOT_A_STRING: { connectionString: 42 },
    HYPERDRIVE_NULL: null,
    DB: { connectionString: "postgresql://not-an-inventory-database" },
    BETTER_AUTH_SECRET: "a secret",
  };

  it("sends every shared company to the shared database", () => {
    expect(inventoryDatabaseFor(bindings, shared)).toEqual({ ok: true, connectionString: "postgresql://shared" });
    expect(inventoryDatabaseFor(bindings, otherShared)).toEqual({ ok: true, connectionString: "postgresql://shared" });
  });

  it("ignores a binding name on a shared context: the tier decides, and shared means the shared binding", () => {
    expect(inventoryDatabaseFor(bindings, { tier: "shared", databaseBinding: "HYPERDRIVE_DEDICATED" })).toEqual({ ok: true, connectionString: "postgresql://shared" });
  });

  it("fails closed for a dedicated company whose binding is missing, misnamed, empty or not a database", () => {
    for (const databaseBinding of [
      null,
      "",
      "HYPERDRIVE_MISSING",
      "HYPERDRIVE_EMPTY",
      "HYPERDRIVE_NOT_A_STRING",
      "HYPERDRIVE_NULL",
      "DB",
      "BETTER_AUTH_SECRET",
      "hyperdrive_dedicated",
      // The shared binding itself does not have the dedicated shape (HYPERDRIVE_<NAME>), so a registry row can
      // never send a dedicated company into the shared database.
      "HYPERDRIVE",
      "HYPERDRIVE_",
      " HYPERDRIVE_DEDICATED",
    ]) {
      const route = inventoryDatabaseFor(bindings, { tier: "dedicated", databaseBinding });
      expect(route.ok, String(databaseBinding)).toBe(false);
      if (!route.ok) {
        expect(route.message).toContain("not available");
        // The refusal names no connection string.
        expect(route.message).not.toContain("postgresql://");
      }
    }
  });

  it("would send a dedicated company only to its own, well-named binding", () => {
    expect(inventoryDatabaseFor(bindings, { tier: "dedicated", databaseBinding: "HYPERDRIVE_DEDICATED" })).toEqual({
      ok: true,
      connectionString: "postgresql://dedicated",
    });
  });

  it("fails closed when the shared binding itself is missing or empty", () => {
    expect(inventoryDatabaseFor({}, shared).ok).toBe(false);
    expect(inventoryDatabaseFor({ HYPERDRIVE: { connectionString: "" } }, shared).ok).toBe(false);
    expect(inventoryDatabaseFor({ HYPERDRIVE: {} }, shared).ok).toBe(false);
  });

  it("is not fooled by a binding name inherited from the object's prototype", () => {
    const tricky = Object.create({ HYPERDRIVE_PROTO: { connectionString: "postgresql://inherited" } }) as object;
    expect(inventoryDatabaseFor(tricky, { tier: "dedicated", databaseBinding: "HYPERDRIVE_PROTO" }).ok).toBe(false);
    // Nor by a name that exists on every object.
    for (const databaseBinding of ["constructor", "__proto__", "toString"]) {
      expect(inventoryDatabaseFor(bindings, { tier: "dedicated", databaseBinding }).ok, databaseBinding).toBe(false);
    }
  });
});

describe("the router with this Worker's real bindings", () => {
  it("routes the shared tier to the HYPERDRIVE binding", () => {
    const route = inventoryDatabaseFor(env, shared);
    expect(route.ok).toBe(true);
    if (route.ok) expect(route.connectionString).toBe((env as unknown as { HYPERDRIVE: Hyperdrive }).HYPERDRIVE.connectionString);
  });

  it("has no dedicated database bound, so a dedicated company fails closed", () => {
    for (const databaseBinding of ["HYPERDRIVE_ENTERPRISE", "HYPERDRIVE_DEDICATED"]) {
      expect(inventoryDatabaseFor(env, { tier: "dedicated", databaseBinding }).ok, databaseBinding).toBe(false);
    }
  });

  it("a company the registry marks dedicated is refused, end to end, never sent to the shared database", async () => {
    const orgId = await addCompany("Registry Dedicated Co");
    const caller = await addPerson("Dedicated Person", orgId, "member");
    await env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", new Date().toISOString())
      .run();
    const resolved = await resolveTenant(env.DB, { sub: caller.userId, [ORG_CLAIM]: orgId }, ORG_CLAIM);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.context).toMatchObject({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
    const route = inventoryDatabaseFor(env, resolved.context);
    expect(route).toEqual({ ok: false, message: expect.stringContaining("not available") });
  });

  it("a company with no registry row is on the shared tier", async () => {
    const orgId = await addCompany("Registry Shared Co");
    const caller = await addPerson("Shared Person", orgId, "admin");
    const resolved = await resolveTenant(env.DB, { sub: caller.userId, [ORG_CLAIM]: orgId }, ORG_CLAIM);
    expect(resolved.ok && resolved.context.tier).toBe("shared");
    if (resolved.ok) expect(inventoryDatabaseFor(env, resolved.context).ok).toBe(true);
  });
});
