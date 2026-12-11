// The structured log line and the custom spans (src/observability.ts).
//
// What these catch that the other tests do not: a tool call that logs nothing (so a failure in production is
// invisible), a log line that leaks an argument (a note with an email, a search word) or a secret, and a span helper
// that swallows an error or changes a tool's answer.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { periodOf, PLANS } from "../src/billing/plans";
import { companyUsageFor } from "../src/billing/usage";
import { inSpan, logToolCall } from "../src/observability";
import { DEMO_COMPANY } from "./fixtures";
import { as, callerOf, freshCompany } from "./mcp";
import type { CompanySeed } from "./seed";

// The fields of every tool_call line in the tests (no release info is passed to createServer here, and errorType is
// only there when the call did not succeed).
const LOG_FIELDS = ["clientId", "durationMs", "event", "orgId", "outcome", "requestId", "tier", "tool", "userId"];

const SHOP: CompanySeed = {
  suppliers: [{ name: "Observed Wholesale", lead_time_days: 2 }],
  products: [{ sku: "LAMP-1", name: "Desk lamp", unit: "pcs", unit_cost: 900, reorder_point: 2, reorder_qty: 5, supplier: "Observed Wholesale", on_hand: 10 }],
};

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
    const base = { tool: "show_stock", orgId: "org-a", userId: "user-a", requestId: "req-1", clientId: null, tier: "shared", durationMs: 12 };
    logToolCall({ ...base, outcome: "ok" });
    logToolCall({ ...base, outcome: "failed", errorType: "DatabaseError:57014" });
    expect(toolLines(log)).toEqual([{ event: "tool_call", ...base, outcome: "ok" }]);
    expect(toolLines(error)).toEqual([{ event: "tool_call", ...base, outcome: "failed", errorType: "DatabaseError:57014" }]);
  });

  it("carries the environment and the Worker version when they are known", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const base = { tool: "show_stock", orgId: "org-a", userId: "user-a", requestId: "req-1", clientId: "claude", tier: "shared", durationMs: 3, outcome: "ok" as const };
    logToolCall({ ...base, environment: "staging", versionId: "v-123" });
    expect(toolLines(log)).toEqual([{ event: "tool_call", ...base, environment: "staging", versionId: "v-123" }]);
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
  it("logs the tool, company, person, request, client app, duration and outcome, and never the arguments", async () => {
    const staff = as(callerOf(await freshCompany(SHOP), "member", `observe-${crypto.randomUUID()}`));
    const log = vi.spyOn(console, "log");
    await staff.ok("record_stock_movement", { sku: "LAMP-1", kind: "return", quantity: 1, note: "Secret Basmati returned by private.buyer@example.com" });

    const lines = toolLines(log);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(Object.keys(line!).sort()).toEqual(LOG_FIELDS);
    expect(line).toMatchObject({
      tool: "record_stock_movement",
      orgId: staff.caller.orgId,
      userId: staff.caller.userId,
      requestId: staff.caller.requestId,
      clientId: "test-client",
      tier: staff.caller.tier,
      outcome: "ok",
    });
    expect(line!.durationMs).toBeTypeOf("number");
    const text = JSON.stringify(line);
    expect(text).not.toContain("private.buyer@example.com");
    expect(text).not.toContain("Basmati");
    expect(text).not.toContain("LAMP-1");
    expect(text).not.toContain(env.CONFIRMATION_KEY);
  });

  it("logs a tool's own error as outcome error, with the error type", async () => {
    const staff = as(callerOf(DEMO_COMPANY, "member", `observe-${crypto.randomUUID()}`));
    const log = vi.spyOn(console, "log");
    // A product this company does not have: the tool answers with an error result, not an exception.
    await staff.tool("list_stock_movements", { sku: "NOPE-404" });
    const lines = toolLines(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ tool: "list_stock_movements", outcome: "error", errorType: "tool_error" });
    expect(JSON.stringify(lines[0])).not.toContain("NOPE-404");
  });

  it("logs a call refused by the plan's monthly limit as refused, plan_limit", async () => {
    const orgId = await freshCompany(SHOP);
    // The test billing puts every company on the Team plan: use up all of its units for this month.
    const team = PLANS.team.monthlyUnits;
    await companyUsageFor(env.COMPANY_USAGE, { orgId }).charge(team, periodOf(new Date()), Date.now(), { plan: "team", status: "active" });
    const staff = as(callerOf(orgId, "member", `observe-${crypto.randomUUID()}`));
    const log = vi.spyOn(console, "log");
    expect((await staff.tool("show_stock")).isError).toBe(true);
    const lines = toolLines(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ tool: "show_stock", orgId, outcome: "refused", errorType: "plan_limit" });
  });
});
