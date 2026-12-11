// Step 17: the structured log line and the custom spans (src/observability.ts).
//
// What these catch that the other tests do not: a tool call that logs nothing (so a failure in production is
// invisible), a log line that leaks an argument (an email, a product name) or a secret, and a span helper that
// swallows an error or changes a tool's answer.
import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { inSpan, logToolCall } from "../src/observability";
import { createServer } from "../src/server";
import { contextFor, testServices } from "./context";

const DATABASE_URL = inject("testDatabaseUrl");
const LOG_FIELDS = ["clientId", "durationMs", "event", "orgId", "outcome", "requestId", "tier", "tool", "userId"];

afterEach(() => vi.restoreAllMocks());

function toolLines(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "tool_call");
}

describe("logToolCall", () => {
  it("writes one JSON line, and a failed call goes to the error stream", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const base = { tool: "list_orders", orgId: "org-a", userId: "user-a", requestId: "req-1", clientId: null, tier: "shared", durationMs: 12 };
    logToolCall({ ...base, outcome: "ok" });
    logToolCall({ ...base, outcome: "failed", errorType: "DatabaseError:57014" });
    expect(toolLines(log)).toEqual([{ event: "tool_call", ...base, outcome: "ok" }]);
    expect(toolLines(error)).toEqual([{ event: "tool_call", ...base, outcome: "failed", errorType: "DatabaseError:57014" }]);
  });
});

describe("inSpan", () => {
  it("returns the work's answer unchanged", async () => {
    expect(await inSpan("test.span", { "stockroom.org_id": "org-a", empty: undefined }, async () => 42)).toBe(42);
  });

  it("throws the work's error on, unchanged", async () => {
    const failure = new Error("boom");
    await expect(inSpan("test.span", {}, async () => Promise.reject(failure))).rejects.toBe(failure);
  });
});

describe("one structured line per tool call, through the MCP path", () => {
  function as(userId: string) {
    const caller = contextFor({ userId, orgId: "observe-" + userId, role: "member" });
    const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, caller, testServices()), { route: "/mcp" });
    return {
      caller,
      call: async (name: string, args: Record<string, unknown> = {}) => {
        const response = await handler.fetch(
          new Request("https://example.com/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
          }),
        );
        return response.text();
      },
    };
  }

  it("logs the tool, company, person, request, client app, duration and outcome, and never the arguments", async () => {
    const log = vi.spyOn(console, "log");
    const { caller, call } = as(`p${Date.now()}`);
    await call("add_to_draft", { product: "Secret Basmati Rice", quantity: 3, customer_email: "private.buyer@example.com" });

    const lines = toolLines(log);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(Object.keys(line!).sort()).toEqual(LOG_FIELDS);
    expect(line).toMatchObject({
      tool: "add_to_draft",
      orgId: caller.orgId,
      userId: caller.userId,
      requestId: caller.requestId,
      clientId: "test-client",
      tier: caller.tier,
      outcome: "ok",
    });
    expect(line!.durationMs).toBeTypeOf("number");
    const text = JSON.stringify(line);
    expect(text).not.toContain("private.buyer@example.com");
    expect(text).not.toContain("Basmati");
    expect(text).not.toContain(env.CONFIRMATION_KEY);
  }, 60_000);

  it("logs a tool's own error as outcome error, with the error type", async () => {
    const log = vi.spyOn(console, "log");
    const { call } = as(`q${Date.now()}`);
    // A report this company does not have: the tool answers with an error result, not an exception.
    await call("get_report_status", { report_id: "00000000-0000-4000-8000-00000000f17e" });
    const [line] = toolLines(log);
    expect(line).toMatchObject({ tool: "get_report_status", outcome: "error", errorType: "tool_error" });
  }, 60_000);
});
