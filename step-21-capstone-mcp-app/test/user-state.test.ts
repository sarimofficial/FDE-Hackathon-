// The UserState Durable Object (src/user-state.ts): each person's rate limits and spent confirmations.
// The object is tested directly (naming, the limits under truly simultaneous calls, per-person independence), then
// through the real MCP path (tools/call) to prove the write limit is applied to every tool that is not read-only.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenancy/names";
import { RATE_LIMIT, READ_RATE_LIMIT, userStateFor } from "../src/user-state";
import { as, callerOf, freshCompany, textOf } from "./mcp";
import type { CompanySeed } from "./seed";

const fresh = () => crypto.randomUUID();
const person = (orgId = fresh(), userId = fresh()) => ({ orgId, userId });

describe("naming: one object per person per company, from the verified context only", () => {
  it("the same user ID in two companies is two different objects", async () => {
    expect(tenantObjectName({ orgId: "co-a", userId: "same" })).not.toBe(tenantObjectName({ orgId: "co-b", userId: "same" }));
    const a = userStateFor(env.USER_STATE, person("co-a-" + fresh(), "same"));
    const b = userStateFor(env.USER_STATE, person("co-b-" + fresh(), "same"));
    // Company A's person uses up their limit and spends a confirmation...
    for (let i = 0; i < RATE_LIMIT; i++) await a.takeWriteSlot();
    expect(await a.takeWriteSlot()).toMatchObject({ ok: false });
    const nonce = fresh();
    expect(await a.redeemConfirmation(nonce, Date.now() + 60_000)).toBe(true);
    // ...and company B's person with the same user ID sees none of it.
    expect(await b.takeWriteSlot()).toMatchObject({ ok: true, remaining: RATE_LIMIT - 1 });
    expect(await b.redeemConfirmation(nonce, Date.now() + 60_000)).toBe(true);
  });

  it("refuses a name part that could forge another company's prefix", () => {
    expect(() => tenantObjectName({ orgId: "x:org:other-company", userId: "u" })).toThrow();
    expect(() => tenantObjectName({ orgId: "co", userId: "u:user:someone" })).toThrow();
  });

  it("two people in one company do not share an object either", async () => {
    const org = fresh();
    const one = userStateFor(env.USER_STATE, person(org, "ayesha"));
    const two = userStateFor(env.USER_STATE, person(org, "bilal"));
    const nonce = fresh();
    expect(await one.redeemConfirmation(nonce, Date.now() + 60_000)).toBe(true);
    expect(await one.redeemConfirmation(nonce, Date.now() + 60_000)).toBe(false); // spent for Ayesha
    expect(await two.redeemConfirmation(nonce, Date.now() + 60_000)).toBe(true); // Bilal's own object
  });
});

describe("the per-person rate limits", () => {
  it(`lets exactly ${RATE_LIMIT} of ${RATE_LIMIT + 10} truly simultaneous write calls through`, async () => {
    const me = userStateFor(env.USER_STATE, person());
    const verdicts = await Promise.all(Array.from({ length: RATE_LIMIT + 10 }, () => me.takeWriteSlot()));
    expect(verdicts.filter((v) => v.ok)).toHaveLength(RATE_LIMIT);
    const refused = verdicts.filter((v) => !v.ok);
    expect(refused).toHaveLength(10);
    for (const v of refused) expect(v).toMatchObject({ ok: false, retryAfterSeconds: expect.any(Number) });
    // Only the first refusal of the minute is marked for the audit log; the rest of the flood is not.
    expect(refused.filter((v) => !v.ok && v.first)).toHaveLength(1);
  });

  it(`lets exactly ${READ_RATE_LIMIT} of ${READ_RATE_LIMIT + 10} truly simultaneous reads through, on a counter of their own`, async () => {
    const me = userStateFor(env.USER_STATE, person());
    const verdicts = await Promise.all(Array.from({ length: READ_RATE_LIMIT + 10 }, () => me.takeReadSlot()));
    expect(verdicts.filter((v) => v.ok)).toHaveLength(READ_RATE_LIMIT);
    expect(verdicts.filter((v) => !v.ok)).toHaveLength(10);
    // Reads used up, writes untouched: the two limits are counted apart.
    expect(await me.takeWriteSlot()).toMatchObject({ ok: true, remaining: RATE_LIMIT - 1 });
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

describe("through the MCP path", () => {
  // A shop of the test's own: the calls that get through really write, so they must not touch anyone else's stock.
  const SHOP: CompanySeed = {
    suppliers: [{ name: "Corner Wholesale", lead_time_days: 2 }],
    products: [{ sku: "PEN-BLUE", name: "Blue pen", unit: "box", unit_cost: 300, reorder_point: 4, reorder_qty: 10, supplier: "Corner Wholesale", on_hand: 50 }],
    purchase_orders: [{ po_no: "PO-0001", supplier: "Corner Wholesale", status: "approved", lines: [["PEN-BLUE", 10]], days_ago: 1 }],
  };
  const onHand = async (client: ReturnType<typeof as>) =>
    (await client.ok<{ rows: { sku: string; on_hand: number }[] }>("show_stock", { search: "PEN-BLUE" })).rows[0]!.on_hand;

  it(`the ${RATE_LIMIT + 1}st write call in a minute is refused with a clear, recoverable error; reading still works`, async () => {
    const staffCaller = callerOf(await freshCompany(SHOP), "member");
    const staff = as(staffCaller);
    // The first RATE_LIMIT - 1 slots are spent straight on the person's object, to keep the test quick; the last one
    // through the tool proves a call through MCP spends exactly one.
    const stub = userStateFor(env.USER_STATE, staffCaller);
    for (let i = 0; i < RATE_LIMIT - 1; i++) expect((await stub.takeWriteSlot()).ok).toBe(true);
    const last = await staff.ok<{ on_hand: number }>("record_stock_movement", { sku: "PEN-BLUE", kind: "sale", quantity: 1 });
    expect(last.on_hand).toBe(49);
    const refused = await staff.tool("record_stock_movement", { sku: "PEN-BLUE", kind: "sale", quantity: 1 });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/Rate limit.*Nothing was changed.*Wait \d+ second/s);
    // Read-only tools are not counted against the write limit, and show that the refused sale changed nothing.
    expect(await onHand(staff)).toBe(49);
  });

  it("every tool that is not read-only is limited: a limited person cannot call any of them", async () => {
    const orgId = await freshCompany(SHOP);
    const managerCaller = callerOf(orgId, "admin");
    const manager = as(managerCaller);
    // Valid arguments for each, so the schema never refuses first: the limit must be what says no.
    const writes: Record<string, Record<string, unknown>> = {
      record_stock_movement: { sku: "PEN-BLUE", kind: "sale", quantity: 1 },
      record_stock_count: { sku: "PEN-BLUE", counted: 1 },
      add_product: { sku: "NEW-1", name: "New product", unit_cost: 1 },
      update_product: { sku: "PEN-BLUE", reorder_point: 1 },
      add_supplier: { name: "New Supplier" },
      create_purchase_order: { supplier: "Corner Wholesale", lines: [{ sku: "PEN-BLUE", quantity: 1 }] },
      approve_purchase_order: { po_no: "PO-0001" },
      receive_purchase_order: { po_no: "PO-0001" },
      cancel_purchase_order: { po_no: "PO-0001" },
      update_company_settings: { currency: "USD" },
      invite_member: { email: "someone@example.com" },
      remove_member: { email: "someone@example.com" },
      upgrade_plan: { plan: "pro" },
    };
    // The list above is every tool the server marks as not read-only, so a write tool added later must be added here.
    const { result } = await manager.rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>("tools/list", {});
    const notReadOnly = result!.tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    expect(notReadOnly).toEqual(Object.keys(writes).sort());

    const stub = userStateFor(env.USER_STATE, managerCaller);
    for (let i = 0; i < RATE_LIMIT; i++) await stub.takeWriteSlot();
    for (const [name, args] of Object.entries(writes)) {
      const refused = await manager.tool(name, args);
      expect(refused.isError, name).toBe(true);
      expect(textOf(refused), name).toMatch(/^Rate limit/);
    }
    // Nothing moved: the stock, the order and the catalog are as they were.
    expect(await onHand(manager)).toBe(50);
    const order = await manager.ok<{ purchase_order: { status: string } }>("get_purchase_order", { po_no: "PO-0001" });
    expect(order.purchase_order.status).toBe("approved");
    expect((await manager.ok<{ rows: unknown[] }>("show_stock")).rows).toHaveLength(1);
  }, 120_000); // thirteen refused calls, each audited once at most, then three reads
});
