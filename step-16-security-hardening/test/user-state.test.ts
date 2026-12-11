// Step 11: the UserState Durable Object (src/user-state.ts) and the tools built on it.
// The object is tested directly (naming, the draft, the rate limit under truly simultaneous
// calls, the alarm), then through the real MCP path (tools/call) to prove the write-tool
// limit is applied to every tool that is not read-only. Saving the order in Neon is
// covered by the existing create_order tests; these tests need no database rows.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, inject, it } from "vitest";
import { createServer } from "../src/server";
import { tenantObjectName } from "../src/tenancy/names";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, RATE_LIMIT, userStateFor } from "../src/user-state";
import { confirmedCall, contextFor, testServices } from "./context";

const DATABASE_URL = inject("testDatabaseUrl");
const fresh = () => crypto.randomUUID();
const person = (orgId = fresh(), userId = fresh()) => ({ orgId, userId });

describe("naming: one object per person per company, from the verified context only", () => {
  it("the same user ID in two companies is two different objects", async () => {
    expect(tenantObjectName({ orgId: "co-a", userId: "same" })).not.toBe(tenantObjectName({ orgId: "co-b", userId: "same" }));
    const a = userStateFor(env.USER_STATE, person("co-a-" + fresh(), "same"));
    const b = userStateFor(env.USER_STATE, person("co-b-" + fresh(), "same"));
    await a.addToDraft({ product: "Rice", quantity: 2, customer_email: "a@example.com" });
    expect((await a.viewDraft())?.items).toEqual([{ product: "Rice", quantity: 2 }]);
    expect(await b.viewDraft()).toBeNull(); // company B's person with the same user ID sees nothing
  });

  it("two people in one company do not share a draft either", async () => {
    const org = fresh();
    const one = userStateFor(env.USER_STATE, person(org, "ayesha"));
    const two = userStateFor(env.USER_STATE, person(org, "bilal"));
    await one.addToDraft({ product: "Flour", quantity: 1 });
    expect(await two.viewDraft()).toBeNull();
  });
});

describe("the draft order", () => {
  it("adds lines, adds to a product already there (any case), and keeps the customer and date", async () => {
    const me = userStateFor(env.USER_STATE, person());
    await me.addToDraft({ product: "Atta 10 kg", quantity: 2, customer_email: "buyer@example.com", order_date: "2026-12-01" });
    const second = await me.addToDraft({ product: "atta 10 KG", quantity: 3 });
    expect(second).toMatchObject({ ok: true });
    const draft = await me.viewDraft();
    expect(draft).toMatchObject({ customer_email: "buyer@example.com", order_date: "2026-12-01", items: [{ product: "Atta 10 kg", quantity: 5 }] });
  });

  it("refuses a 21st line and a quantity above 1000, and leaves the draft as it was", async () => {
    const me = userStateFor(env.USER_STATE, person());
    for (let i = 0; i < MAX_DRAFT_LINES; i++) await me.addToDraft({ product: `Product ${i}`, quantity: 1 });
    expect(await me.addToDraft({ product: "One too many", quantity: 1 })).toMatchObject({ ok: false });
    await me.addToDraft({ product: "Product 0", quantity: 999 });
    expect(await me.addToDraft({ product: "Product 0", quantity: 1 })).toMatchObject({ ok: false });
    expect((await me.viewDraft())!.items).toHaveLength(MAX_DRAFT_LINES);
  });

  it("two parallel submits cannot both start: the second is told the draft is busy", async () => {
    const me = userStateFor(env.USER_STATE, person());
    await me.addToDraft({ product: "Rice", quantity: 1, customer_email: "x@example.com" });
    const [first, second] = await Promise.all([me.startSubmit(), me.startSubmit()]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    await me.releaseSubmit(); // a failed submit gives the draft back
    expect(await me.startSubmit()).toMatchObject({ ok: true });
    await me.clearDraft();
    expect(await me.startSubmit()).toEqual({ ok: false, reason: "empty" });
  });
});

describe("the per-person rate limit", () => {
  it("lets exactly 20 of 30 truly simultaneous calls through", async () => {
    const me = userStateFor(env.USER_STATE, person());
    const verdicts = await Promise.all(Array.from({ length: 30 }, () => me.takeWriteSlot()));
    expect(verdicts.filter((v) => v.ok)).toHaveLength(RATE_LIMIT);
    const refused = verdicts.filter((v) => !v.ok);
    expect(refused).toHaveLength(10);
    for (const v of refused) expect(v).toMatchObject({ ok: false, retryAfterSeconds: expect.any(Number) });
  });

  it("is per person: one person at the limit does not slow another", async () => {
    const org = fresh();
    const busy = userStateFor(env.USER_STATE, person(org, "busy"));
    const calm = userStateFor(env.USER_STATE, person(org, "calm"));
    for (let i = 0; i < RATE_LIMIT; i++) await busy.takeWriteSlot();
    expect(await busy.takeWriteSlot()).toMatchObject({ ok: false });
    expect(await calm.takeWriteSlot()).toMatchObject({ ok: true });
  });
});

describe("the alarm", () => {
  it("clears a draft untouched for a day, and keeps a fresh one", async () => {
    const stale = userStateFor(env.USER_STATE, person());
    await stale.addToDraft({ product: "Rice", quantity: 1 });
    await runInDurableObject(stale, async (_instance, state) => {
      state.storage.sql.exec("UPDATE draft SET updated_at = ?", Date.now() - DRAFT_TTL_MS - 1000);
    });
    expect(await runDurableObjectAlarm(stale)).toBe(true);
    expect(await stale.viewDraft()).toBeNull();

    const fresh1 = userStateFor(env.USER_STATE, person());
    await fresh1.addToDraft({ product: "Rice", quantity: 1 });
    await runDurableObjectAlarm(fresh1);
    expect(await fresh1.viewDraft()).not.toBeNull(); // touched today: it stays
  });
});

describe("through the MCP path", () => {
  function as(userId: string) {
    const caller = contextFor({ userId, orgId: "limit-" + userId, role: "member" });
    const handler = createMcpHandler(() => createServer(env.DB, DATABASE_URL, caller, testServices()), { route: "/mcp" });
    return async (name: string, args: Record<string, unknown> = {}) => {
      const response = await handler.fetch(
        new Request("https://example.com/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        }),
      );
      const body = await response.text();
      const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
      return JSON.parse(json).result as { isError?: boolean; structuredContent?: any; content: { text: string }[] }; // eslint: test helper reads loosely
    };
  }

  it("builds a draft over several calls and shows it back", async () => {
    const call = as(fresh());
    await call("add_to_draft", { product: "Rice 5 kg", quantity: 4, customer_email: "buyer@example.com" });
    await call("add_to_draft", { product: "Flour", quantity: 2 });
    const viewed = await call("view_draft");
    expect(viewed.isError).toBeFalsy();
    expect(viewed.structuredContent.draft.items).toEqual([
      { product: "Rice 5 kg", quantity: 4 },
      { product: "Flour", quantity: 2 },
    ]);
    // Step 16: throwing a draft away needs the person to type CLEAR (src/confirm.ts); the helper answers.
    expect((await confirmedCall((args) => call("clear_draft", args), {})).isError).toBeFalsy();
    expect((await call("view_draft")).structuredContent.draft).toBeNull();
  });

  it("refuses submit_draft with no draft, and one with no customer, and keeps the draft", async () => {
    const call = as(fresh());
    expect((await call("submit_draft")).content[0].text).toMatch(/no draft order/i);
    await call("add_to_draft", { product: "Rice", quantity: 1 });
    expect((await call("submit_draft")).content[0].text).toMatch(/no customer/i);
    expect((await call("view_draft")).structuredContent.draft.items).toHaveLength(1);
  });

  it("the 21st write call in a minute is refused with a clear, recoverable error; reading still works", async () => {
    const call = as(fresh());
    for (let i = 0; i < RATE_LIMIT; i++) expect((await call("clear_draft")).isError, `call ${i + 1}`).toBeFalsy();
    const refused = await call("clear_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Rate limit.*Nothing was changed.*Wait \d+ second/s);
    expect((await call("view_draft")).isError).toBeFalsy(); // read-only tools are not counted
  });

  it("every tool that is not read-only is limited: a limited person cannot call any of them", async () => {
    const call = as(fresh());
    for (let i = 0; i < RATE_LIMIT; i++) await call("clear_draft");
    // Not read-only tools that need no database to be refused first.
    for (const [name, args] of [
      ["add_to_draft", { product: "Rice", quantity: 1 }],
      ["submit_draft", {}],
      ["clear_draft", {}],
    ] as const) {
      const result = await call(name, args as Record<string, unknown>);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text, name).toMatch(/Rate limit/);
    }
  });
});
