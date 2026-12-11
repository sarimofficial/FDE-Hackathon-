// Billing can't be tricked. Plans, usage limits, Stripe's webhook and the upgrade link, against the run's own
// Postgres (as stockroom_app, under row-level security) and the real CompanyUsage Durable Objects.
//
// What must hold:
// - a staff member (not an owner or admin) cannot upgrade the company;
// - a webhook for a Checkout session recorded against company A cannot change company B's plan, even when its
//   metadata names B;
// - the same event delivered twice changes the plan once;
// - an older event arriving after a newer one does not undo it;
// - twenty tool calls at once cannot go past the usage limit.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mintCheckoutTicket } from "../src/billing/checkout-link";
import { periodOf, PLANS } from "../src/billing/plans";
import { processStripeWebhook, startCheckout } from "../src/billing/routes";
import { readPlan } from "../src/billing/store";
import { signStripePayload, verifyStripeSignature } from "../src/billing/stripe";
import { companyUsageFor } from "../src/billing/usage";
import type { TenantContext as Caller } from "../src/tenancy/context";
import { companyForStripe } from "../src/tenant";
import { testBilling } from "./context";
import { addPerson, as, asOwner, DATABASE_URL, freshCompany, textOf, type ToolResult } from "./mcp";
import type { CompanySeed } from "./seed";

const WEBHOOK_SECRET = "whsec_test_only_not_a_real_secret";
const PRICES = { pro: "price_test_pro", team: "price_test_team" };
const nowSeconds = () => Math.floor(Date.now() / 1000);

// ---------- companies and people ----------

const SHOP: CompanySeed = {
  suppliers: [{ name: "Billing Wholesale", lead_time_days: 3 }],
  products: [{ sku: "WIDGET-1", name: "Widget", unit: "pcs", unit_cost: 100, reorder_point: 5, reorder_qty: 10, supplier: "Billing Wholesale", on_hand: 20 }],
};

interface Company {
  orgId: string;
  manager: Caller; // a Better Auth owner: "admin" to the server
  staff: Caller; // a Better Auth member
}

// A company of the test's own: its inventory in Postgres, and the company and two people in D1 (the upgrade link
// reads the person's role there again when it is opened).
async function newCompany(): Promise<Company> {
  const orgId = await freshCompany(SHOP);
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(orgId, orgId, orgId, new Date().toISOString())
    .run();
  const manager = await addPerson("Billing Manager", orgId, "owner");
  const staff = await addPerson("Billing Staff", orgId, "member");
  return { orgId, manager, staff };
}

const setRole = (who: Caller, role: string) =>
  env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, who.userId, who.orgId).run();

// One query as the owner, inside a transaction with the company set: the billing tables force row-level security,
// on the owner too.
async function asCompany<T extends Record<string, unknown>>(orgId: string, sql: string, params: unknown[] = []): Promise<T[]> {
  return asOwner(async (owner) => {
    await owner.query("BEGIN");
    try {
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const rows = (await owner.query(sql, params)).rows as T[];
      await owner.query("COMMIT");
      return rows;
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    }
  });
}

const storedPlan = (orgId: string) => readPlan(DATABASE_URL, { orgId });
const usageOf = (orgId: string) => companyUsageFor(env.COMPANY_USAGE, { orgId });
const useUp = (orgId: string, units = PLANS.free.monthlyUnits) =>
  usageOf(orgId).charge(units, periodOf(new Date()), Date.now(), { plan: "free", status: "active" });

// The billing the server really uses: plans read from the test Postgres, the real usage objects.
const realBilling = () => testBilling({ planFor: (caller) => readPlan(DATABASE_URL, caller) });
const connect = (who: Caller) => as(who, { billing: realBilling() });

// ---------- Stripe, played by the test ----------

async function webhook(event: Record<string, unknown>, options: { secret?: string; signedAt?: number } = {}) {
  const raw = JSON.stringify(event);
  const signature = await signStripePayload(raw, options.secret ?? WEBHOOK_SECRET, options.signedAt ?? nowSeconds());
  const request = new Request("https://example.com/stripe/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: raw });
  return processStripeWebhook(request, { webhookSecret: WEBHOOK_SECRET, prices: PRICES, billingDb: DATABASE_URL, usage: env.COMPANY_USAGE });
}
let seq = 0;
const eventId = () => `evt_test${Date.now()}${++seq}`;
const subId = () => `sub_test${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
function checkoutCompleted(sessionId: string, subscription: string, created: number, metadata: Record<string, string> = {}) {
  return {
    id: eventId(),
    type: "checkout.session.completed",
    created,
    livemode: false,
    data: {
      object: { id: sessionId, mode: "subscription", status: "complete", payment_status: "paid", customer: "cus_test123", subscription, metadata, client_reference_id: metadata.org_id ?? null },
    },
  };
}
function subscriptionEvent(type: "customer.subscription.updated" | "customer.subscription.deleted", subscription: string, created: number, price = PRICES.pro, status = "active") {
  return {
    id: eventId(),
    type,
    created,
    livemode: false,
    data: { object: { id: subscription, status: type.endsWith("deleted") ? "canceled" : status, customer: "cus_test123", items: { data: [{ price: { id: price } }] } } },
  };
}

// Opens an upgrade link the way a browser would, with Stripe's API played by a fake that records the session.
async function openUpgradeLink(who: Caller, plan: "pro" | "team" = "pro", ticket?: string) {
  const token = ticket ?? (await mintCheckoutTicket(env.CONFIRMATION_KEY, who, plan, nowSeconds()));
  const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const calls: { body: string }[] = [];
  const result = await startCheckout(token, {
    db: env.DB,
    key: env.CONFIRMATION_KEY,
    secretKey: "sk_test_only_a_fake_for_tests",
    prices: PRICES,
    baseUrl: "http://localhost:8787",
    billingDb: DATABASE_URL,
    upgradeLinks: true,
    fetcher: async (_url, init) => {
      calls.push({ body: String(init.body) });
      return Response.json({ id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}` });
    },
  });
  return { result, sessionId, calls };
}

// Pays for an upgrade: the link, then Stripe's checkout.session.completed. Returns the subscription ID.
async function upgrade(company: Company, plan: "pro" | "team" = "pro") {
  const opened = await openUpgradeLink(company.manager, plan);
  expect(opened.result.kind).toBe("redirect");
  const subscription = subId();
  const delivered = await webhook(checkoutCompleted(opened.sessionId, subscription, nowSeconds()));
  expect(delivered.outcome).toBe("applied");
  return { subscription, sessionId: opened.sessionId };
}

// ---------- the tests ----------

describe("plans and usage on every tool call", () => {
  it("a new company is on the free plan, and each call spends one unit (get_my_plan itself is free)", async () => {
    const company = await newCompany();
    const manager = connect(company.manager);
    expect(await manager.ok("get_my_plan")).toMatchObject({ plan: "free", status: "active", used: 0, limit: PLANS.free.monthlyUnits });
    await manager.ok("show_stock");
    await manager.ok("show_stock");
    const after = await manager.ok<{ plan: string; used: number; upgrades: { plan: string; monthly_units: number; price_usd: number; url: string | null }[] }>("get_my_plan");
    expect(after).toMatchObject({ plan: "free", used: 2 });
    // A manager gets upgrade links (to Pro and Team) that open the server's checkout page, outside the chat.
    expect(after.upgrades.map((u) => [u.plan, u.monthly_units, u.price_usd])).toEqual([
      ["pro", 3000, 19],
      ["team", 15000, 49],
    ]);
    for (const u of after.upgrades) expect(u.url).toMatch(/^http:\/\/localhost:8787\/billing\/checkout\?t=/);
  });

  it("staff see the plan and the upgrades, but no upgrade link", async () => {
    const company = await newCompany();
    const plan = await connect(company.staff).ok<{ upgrades: { url: string | null }[]; upgrade_note: string }>("get_my_plan");
    expect(plan.upgrades.length).toBeGreaterThan(0);
    for (const u of plan.upgrades) expect(u.url).toBeNull();
    expect(plan.upgrade_note).toMatch(/owner or admin/);
  });

  it("twenty tool calls at once cannot go past the limit: the Durable Object counts them one at a time", async () => {
    const company = await newCompany();
    const limit = PLANS.free.monthlyUnits;
    // 185 units already used this month: 15 are left for 20 calls.
    expect(await useUp(company.orgId, limit - 15)).toMatchObject({ kind: "ok" });
    const manager = connect(company.manager);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => manager.tool("show_stock", {}, i + 1)));
    const passed = results.filter((r) => !r.isError);
    const refused = results.filter((r) => r.isError);
    expect(passed).toHaveLength(15);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(r.structuredContent).toMatchObject({ limit_reached: true, plan: "free", used: limit, limit });
      expect(textOf(r)).toMatch(/Monthly limit reached.*Nothing was done/);
      expect(textOf(r)).toMatch(/\/billing\/checkout\?t=/); // the manager gets the upgrade link
    }
    expect(await usageOf(company.orgId).used(periodOf(new Date()))).toBe(limit);
    // get_my_plan still works at the limit, so the company can see why and upgrade.
    expect((await manager.tool("get_my_plan")).isError).toBeFalsy();
  });

  it("staff at the limit are told to ask an owner or admin, with no upgrade link", async () => {
    const company = await newCompany();
    await useUp(company.orgId);
    const refused = await connect(company.staff).tool("show_stock");
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/owner or admin/);
    expect(textOf(refused)).not.toMatch(/billing\/checkout/);
    expect(refused.structuredContent).toMatchObject({ limit_reached: true, upgrade_url: null });
  });

  it("one company's usage never counts against another's", async () => {
    const a = await newCompany();
    const b = await newCompany();
    await useUp(a.orgId);
    expect((await connect(a.manager).tool("show_stock")).isError).toBe(true);
    expect((await connect(b.manager).tool("show_stock")).isError).toBeFalsy();
    expect(await usageOf(b.orgId).used(periodOf(new Date()))).toBe(1);
  });
});

describe("upgrading", () => {
  it("staff cannot upgrade the company", async () => {
    const company = await newCompany();
    const refused = await connect(company.staff).tool("upgrade_plan", { plan: "pro" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/Forbidden \(403\): only managers .* can upgrade the company's plan/);
    // And a link minted for them (or for a manager who was demoted since) is refused when it is opened.
    const opened = await openUpgradeLink(company.staff);
    expect(opened.result).toMatchObject({ kind: "refused", status: 403 });
    expect(opened.calls).toHaveLength(0); // Stripe was never asked
  });

  it("a manager's upgrade link cannot be changed, has an expiry, and stops working once they are demoted", async () => {
    const company = await newCompany();
    const other = await newCompany();
    const token = await mintCheckoutTicket(env.CONFIRMATION_KEY, company.manager, "pro", nowSeconds());
    // Swapping the company inside the ticket breaks the seal.
    const [payload, mac] = token.split(".");
    const forged = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")));
    forged.org = other.orgId;
    const forgedPayload = btoa(JSON.stringify(forged)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    expect((await openUpgradeLink(company.manager, "pro", `${forgedPayload}.${mac}`)).result).toMatchObject({ kind: "refused", status: 400 });
    const old = await mintCheckoutTicket(env.CONFIRMATION_KEY, company.manager, "pro", nowSeconds() - 3600);
    expect((await openUpgradeLink(company.manager, "pro", old)).result).toMatchObject({ kind: "refused", status: 410 });
    await setRole(company.manager, "member");
    expect((await openUpgradeLink(company.manager, "pro", token)).result).toMatchObject({ kind: "refused", status: 403 });
  });

  it("a manager gets Stripe's page through a URL-mode elicitation, or a plain link without one; the plan is unchanged until Stripe says so", async () => {
    const company = await newCompany();
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "billing-test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
    };
    const reply = await connect(company.manager).rpc<ToolResult & { resultType?: string; inputRequests?: Record<string, { method: string; params: Record<string, unknown> }> }>(
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "team" }, _meta: meta },
      1,
      { "mcp-method": "tools/call", "mcp-name": "upgrade_plan", "mcp-protocol-version": "2026-07-28" },
    );
    expect(reply.error).toBeUndefined();
    expect(reply.result!.resultType).toBe("input_required");
    const request = Object.values(reply.result!.inputRequests ?? {})[0]!;
    expect(request.params).toMatchObject({ mode: "url" });
    expect(String(request.params.url)).toMatch(/\/billing\/checkout\?t=/);

    const fallback = await connect(company.manager).tool("upgrade_plan", { plan: "team" });
    expect(fallback.isError).toBeFalsy();
    expect(fallback.structuredContent?.checkout_url).toMatch(/\/billing\/checkout\?t=/);
    expect(textOf(fallback)).toMatch(/NOT changed yet/);
    expect(await storedPlan(company.orgId)).toEqual({ plan: "free", status: "active" });

    // Opening the link records the session against THIS company before the browser goes to Stripe.
    const opened = await openUpgradeLink(company.manager, "team");
    expect(opened.result.kind).toBe("redirect");
    expect(opened.calls[0]!.body).toContain(`line_items%5B0%5D%5Bprice%5D=${PRICES.team}`);
    expect(await companyForStripe(DATABASE_URL, "checkout", opened.sessionId)).toBe(company.orgId);
  });
});

describe("Stripe's webhook", () => {
  it("refuses a body without a valid signature, or with an old one", async () => {
    const company = await newCompany();
    const opened = await openUpgradeLink(company.manager);
    const event = checkoutCompleted(opened.sessionId, subId(), nowSeconds());
    expect((await webhook(event, { secret: "whsec_someone_else" })).status).toBe(400);
    expect((await webhook(event, { signedAt: nowSeconds() - 3600 })).status).toBe(400);
    expect(await storedPlan(company.orgId)).toEqual({ plan: "free", status: "active" });
    expect(await verifyStripeSignature("{}", null, WEBHOOK_SECRET, 0)).toBe(false);
  });

  it("a session recorded against company A cannot change company B's plan, even when its metadata names B", async () => {
    const a = await newCompany();
    const b = await newCompany();
    const opened = await openUpgradeLink(a.manager, "team");
    const delivered = await webhook(checkoutCompleted(opened.sessionId, subId(), nowSeconds(), { org_id: b.orgId }));
    expect(delivered).toMatchObject({ status: 200, outcome: "applied", orgId: a.orgId });
    expect(await storedPlan(a.orgId)).toEqual({ plan: "team", status: "active" });
    expect(await storedPlan(b.orgId)).toEqual({ plan: "free", status: "active" });
    // A session this server never recorded changes nothing at all, whatever it names.
    const unknown = await webhook(checkoutCompleted("cs_test_neverrecorded123", subId(), nowSeconds(), { org_id: b.orgId }));
    expect(unknown).toMatchObject({ status: 200, outcome: "unknown_company" });
    expect(await storedPlan(b.orgId)).toEqual({ plan: "free", status: "active" });
  });

  it("the same event delivered twice changes the plan once", async () => {
    const company = await newCompany();
    const opened = await openUpgradeLink(company.manager);
    const event = checkoutCompleted(opened.sessionId, subId(), nowSeconds());
    const [first, second] = await Promise.all([webhook(event), webhook(event)]);
    expect([first.outcome, second.outcome].sort()).toEqual(["applied", "duplicate"]);
    expect((await webhook(event)).outcome).toBe("duplicate");
    expect(await asCompany(company.orgId, "SELECT outcome FROM billing_events WHERE org_id = $1", [company.orgId])).toEqual([{ outcome: "applied" }]);
    expect(await storedPlan(company.orgId)).toEqual({ plan: "pro", status: "active" });
  });

  it("an older event arriving after a newer one does not undo it", async () => {
    const company = await newCompany();
    const { subscription } = await upgrade(company, "pro");
    const now = nowSeconds();
    // The cancellation (newer) arrives first; then a late update from before it (older) says the plan is active.
    expect((await webhook(subscriptionEvent("customer.subscription.deleted", subscription, now + 20))).outcome).toBe("applied");
    expect((await webhook(subscriptionEvent("customer.subscription.updated", subscription, now + 10, PRICES.team))).outcome).toBe("older");
    expect(await storedPlan(company.orgId)).toEqual({ plan: "free", status: "canceled" });
  });

  it("an upgrade raises the limit on the next call, and a cancellation lowers it again", async () => {
    const company = await newCompany();
    const manager = connect(company.manager);
    await useUp(company.orgId);
    expect((await manager.tool("show_stock")).isError).toBe(true);
    const { subscription } = await upgrade(company, "pro");
    // The webhook told the usage object to forget its copy of the plan, so this call reads Pro from Postgres.
    expect((await manager.tool("show_stock")).isError).toBeFalsy();
    expect(await manager.ok("get_my_plan")).toMatchObject({ plan: "pro", status: "active", limit: PLANS.pro.monthlyUnits });
    await webhook(subscriptionEvent("customer.subscription.deleted", subscription, nowSeconds() + 5));
    expect((await manager.tool("show_stock")).isError).toBe(true);
    expect(await manager.ok("get_my_plan")).toMatchObject({ plan: "free", status: "canceled", limit: PLANS.free.monthlyUnits });
  });
});
