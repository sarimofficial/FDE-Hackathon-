// Calling the MCP server the way a client does, as one verified caller: a JSON-RPC request through
// createMcpHandler and createServer, the same path src/index.ts uses once the token is checked. Each test can act as
// a different person or company. Also: people and companies written straight into the test D1, for the tools that
// read membership there.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { expect, inject } from "vitest";
import type { BillingServices } from "../src/billing/meter";
import type { Role } from "../src/identity";
import { createServer } from "../src/server";
import type { TenantContext as Caller } from "../src/tenancy/context";
import { contextFor, testServices } from "./context";
import { seedCompany, type CompanySeed } from "./seed";

// The per-run Postgres database from test/global-setup.ts, reached as stockroom_app.
export const DATABASE_URL = inject("testDatabaseUrl");
// The owner of the same database: only for checks that must look past the policies, and for planting rows.
export const OWNER_URL = inject("testOwnerUrl");

export type ToolResult = {
  isError?: boolean;
  // The shape depends on the tool, so the tests read only the fields they check.
  structuredContent?: Record<string, unknown>;
  content: { type?: string; text: string }[];
  _meta?: Record<string, unknown>;
};
export type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string; data?: unknown } };

export function mcpRequest(id: number, method: string, params: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

// A caller of a company in the test database. src/index.ts would check the membership in D1 first; createServer
// trusts the caller it is given. Staff unless a test says otherwise ("admin" is a manager).
export const callerOf = (orgId: string, role: Role = "member", userId = `user-of-${orgId}-${role}`): Caller => contextFor({ userId, orgId, role });

export function as(caller: Caller, options: { databaseUrl?: string; billing?: BillingServices; services?: Partial<ReturnType<typeof testServices>> } = {}) {
  const services = { ...testServices(options.billing), ...options.services };
  const handler = createMcpHandler(() => createServer(env.DB, options.databaseUrl ?? DATABASE_URL, caller, services), { route: "/mcp" });
  async function rpc<T>(method: string, params: unknown, id = 1, headers: Record<string, string> = {}): Promise<RpcReply<T>> {
    const response = await handler.fetch(mcpRequest(id, method, params, headers));
    expect(response.status).toBe(200);
    const body = await response.text();
    // The handler may answer as plain JSON or as one server-sent event ("data: {...}").
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json);
  }
  async function tool(name: string, args: Record<string, unknown> = {}, id = 1): Promise<ToolResult> {
    const reply = await rpc<ToolResult>("tools/call", { name, arguments: args }, id);
    if (reply.error) throw new Error(`${name}: ${reply.error.message}`);
    return reply.result!;
  }
  // A tool call that must succeed: returns its structured answer.
  async function ok<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await tool(name, args);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    return result.structuredContent as T;
  }
  return { rpc, tool, ok, caller };
}

export const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

// ---------- People and companies, written straight into the test D1 ----------

export async function addCompany(name: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(id, name, `test-${id}`, new Date().toISOString())
    .run();
  return id;
}

export async function addPerson(name: string, orgId: string, role: "owner" | "admin" | "member", email?: string): Promise<Caller> {
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, name, email ?? `${userId}@example.com`, now, now)
    .run();
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, now)
    .run();
  return contextFor({ userId, orgId, role: role === "member" ? "member" : "admin" });
}

// ---------- The test database as its owner ----------

// Work as the owner of the test database: for checks that must look past the policies, and for planting rows.
export async function asOwner<T>(work: (owner: Client) => Promise<T>): Promise<T> {
  const owner = new Client({ connectionString: OWNER_URL });
  // Once closed, the Workers runtime reports "socket has been closed" as an error event; without a listener it is an
  // unhandled rejection.
  owner.on("error", () => undefined);
  await owner.connect();
  try {
    return await work(owner);
  } finally {
    await owner.end();
  }
}

// A company of the test's own, so a test can write without changing what other tests read.
export async function freshCompany(seed: CompanySeed): Promise<string> {
  const orgId = `test-${crypto.randomUUID()}`;
  await asOwner((owner) => seedCompany((sql, params) => owner.query(sql, params), orgId, seed));
  return orgId;
}
