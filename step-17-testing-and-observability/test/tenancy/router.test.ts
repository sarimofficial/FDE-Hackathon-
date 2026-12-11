// Step 07, prompt 4: the tenant router, and the shared and dedicated databases.
// - The router picks the shared database for shared companies and the company's own
//   database for a dedicated one, and fails closed on anything else.
// - The same tools give each company only its own rows in either database.
// - Each Worker role can open only its own database (separate credentials).
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { createServer } from "../../src/server";
import type { TenantContext } from "../../src/tenancy/context";
import { salesDatabaseFor } from "../../src/tenancy/router";
import { contextFor, testServices } from "../context";

const SHARED_URL = inject("testDatabaseUrl");
const ENTERPRISE_URL = inject("testEnterpriseUrl");
const DEMO = "demo";
const ENTERPRISE_COMPANY = "test-enterprise-company";

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

function as(context: TenantContext, databaseUrl: string) {
  const handler = createMcpHandler(() => createServer(env.DB, databaseUrl, context, testServices()), { route: "/mcp" });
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

const shared = contextFor({ userId: "user-of-demo", orgId: DEMO, role: "member" });
const enterprise = contextFor(
  { userId: "user-of-enterprise", orgId: ENTERPRISE_COMPANY, role: "member" },
  { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
);

// ---------- The router itself ----------

describe("the tenant router", () => {
  // Stand-in bindings with recognisable strings; the real ones are Hyperdrive configs.
  const bindings = {
    HYPERDRIVE: { connectionString: "postgresql://shared" },
    HYPERDRIVE_ENTERPRISE: { connectionString: "postgresql://enterprise" },
    HYPERDRIVE_EMPTY: { connectionString: "" },
    DB: { connectionString: "postgresql://not-a-sales-database" },
    BETTER_AUTH_SECRET: "a secret",
  };

  it("sends a shared company to the shared database", () => {
    expect(salesDatabaseFor(bindings, shared)).toEqual({ ok: true, connectionString: "postgresql://shared" });
  });

  it("sends a dedicated company to its own database, and never to the shared one", () => {
    expect(salesDatabaseFor(bindings, enterprise)).toEqual({ ok: true, connectionString: "postgresql://enterprise" });
  });

  it("uses the real Worker's bindings: both Hyperdrive configs exist, and they differ", () => {
    const sharedRoute = salesDatabaseFor(env, shared);
    const enterpriseRoute = salesDatabaseFor(env, enterprise);
    expect(sharedRoute.ok && enterpriseRoute.ok).toBe(true);
    if (sharedRoute.ok && enterpriseRoute.ok) expect(sharedRoute.connectionString).not.toBe(enterpriseRoute.connectionString);
  });

  it("fails closed for a dedicated company whose binding is missing, misnamed, empty or not a database", () => {
    for (const databaseBinding of [null, "", "HYPERDRIVE_MISSING", "HYPERDRIVE_EMPTY", "DB", "BETTER_AUTH_SECRET", "hyperdrive_enterprise", "HYPERDRIVE"]) {
      const route = salesDatabaseFor(bindings, { tier: "dedicated", databaseBinding });
      expect(route.ok, String(databaseBinding)).toBe(false);
      if (!route.ok) expect(route.message).toContain("not available");
    }
  });

  it("fails closed when the shared binding itself is missing", () => {
    expect(salesDatabaseFor({}, shared).ok).toBe(false);
  });

  it("is not fooled by a binding name inherited from the object's prototype", () => {
    const tricky = Object.create({ HYPERDRIVE_PROTO: { connectionString: "postgresql://inherited" } });
    expect(salesDatabaseFor(tricky, { tier: "dedicated", databaseBinding: "HYPERDRIVE_PROTO" }).ok).toBe(false);
  });
});

// ---------- The same tools on both tiers ----------

describe("the same tools on the shared and the dedicated database", () => {
  it("the dedicated company sees its own order, and only that, in its own database", async () => {
    const result = await as(enterprise, ENTERPRISE_URL)("list_orders", { limit: 50 });
    expect(result.isError, result.content[0].text).toBeFalsy();
    const orders = result.structuredContent!.orders as { order_no: string; customer: string; total: number }[];
    expect(orders).toEqual([expect.objectContaining({ order_no: "ENT-1", customer: "Enterprise Secret Customer", total: 10000 })]);
  });

  it("the demo rows the migrations put in the dedicated database stay hidden from its company", async () => {
    const schema = await as(enterprise, ENTERPRISE_URL)("describe_schema", {});
    const tables = schema.structuredContent!.tables as { table: string; rowsForYourCompany: number }[];
    expect(tables.find((table) => table.table === "orders")?.rowsForYourCompany).toBe(1);
  });

  it("a shared company never sees the dedicated company's rows, even pointed at its database", async () => {
    // Even if a bug sent the demo company's context to the enterprise database,
    // row-level security there shows it none of the enterprise company's rows.
    const misrouted = await as(shared, ENTERPRISE_URL)("list_orders", { limit: 50 });
    expect(JSON.stringify(misrouted)).not.toContain("ENT-1");
    expect(JSON.stringify(misrouted)).not.toContain("Enterprise Secret Customer");
  });

  it("the shared database has no trace of the dedicated company", async () => {
    const result = await as(contextFor({ userId: "u", orgId: ENTERPRISE_COMPANY, role: "member" }), SHARED_URL)("list_orders", {
      limit: 50,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent!.orders).toEqual([]);
  });

  it("create_order works the same way in the dedicated database", async () => {
    const result = await as(enterprise, ENTERPRISE_URL)("create_order", {
      customer_email: "buyer@enterprise.example",
      items: [{ product: "Enterprise Product", quantity: 3 }],
    });
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(result.structuredContent).toEqual(expect.objectContaining({ order_no: "SO-1000", total: 15000 }));
  });
});

// ---------- Separate credentials ----------

describe("each Worker role can open only its own database", () => {
  async function connects(url: string): Promise<string> {
    const client = new Client({ connectionString: url });
    client.on("error", () => undefined);
    try {
      await client.connect();
      const { rows } = await client.query<{ who: string }>("SELECT current_user AS who");
      return `connected as ${rows[0].who}`;
    } catch (error) {
      return (error as Error).message;
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  const swapDatabase = (from: string, to: string) => {
    const url = new URL(from);
    url.pathname = new URL(to).pathname;
    return url.toString();
  };

  it("stockroom_app opens the shared database and is refused by the dedicated one", async () => {
    expect(await connects(SHARED_URL)).toBe("connected as stockroom_app");
    expect(await connects(swapDatabase(SHARED_URL, ENTERPRISE_URL))).toContain("permission denied for database");
  });

  it("stockroom_enterprise_app opens the dedicated database and is refused by the shared one", async () => {
    expect(await connects(ENTERPRISE_URL)).toBe("connected as stockroom_enterprise_app");
    expect(await connects(swapDatabase(ENTERPRISE_URL, SHARED_URL))).toContain("permission denied for database");
  });
});
