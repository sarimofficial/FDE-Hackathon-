// Step 20: billing can't be tricked. Plans, usage limits, Stripe's webhook and the upgrade link, against the real
// per-run Postgres (as stockroom_app, under row-level security) and the real CompanyUsage Durable Objects.
//
// What must hold before this step is done (README, "Prove the billing can't be tricked"):
// - a member who is not an owner or admin cannot upgrade the company;
// - a webhook for a Checkout session recorded against company A cannot change company B's plan, even when its
//   metadata names B;
// - the same event delivered twice changes the plan once;
// - an older event arriving after a newer one does not undo it;
// - twenty tool calls at once cannot go past the usage limit;
// - a cancellation while an import is queued stops it at its next run-time check.
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { createServer } from "../src/server";
import type { Role } from "../src/identity";
import { handleQueue } from "../src/imports/consumer";
import { ORDER_IMPORTS_QUEUE } from "../src/imports/message";
import { backgroundRefusal, PLAN_ENDED_REASON, readPlan } from "../src/billing/store";
import { mintCheckoutTicket } from "../src/billing/checkout-link";
import { processStripeWebhook, startCheckout } from "../src/billing/routes";
import { signStripePayload, verifyStripeSignature } from "../src/billing/stripe";
import { companyUsageFor } from "../src/billing/usage";
import { periodOf, PLANS } from "../src/billing/plans";
import { companyForStripe } from "../src/tenant";
import { confirmedCall, contextFor, recordingQueue, testBilling, testServices } from "./context";

vi.setConfig({ testTimeout: 120_000 });

const SHARED_URL = inject("testDatabaseUrl");
const SHARED_OWNER_URL = inject("testOwnerUrl");
const BINDINGS = { HYPERDRIVE: { connectionString: SHARED_URL }, HYPERDRIVE_ENTERPRISE: { connectionString: inject("testEnterpriseUrl") } };
const NOW = () => new Date().toISOString();
const WEBHOOK_SECRET = "whsec_test_only_not_a_real_secret";
const PRICES = { pro: "price_test_pro", team: "price_test_team" };

// ---------- companies and people ----------

interface Person {
  userId: string;
}
async function person(label: string): Promise<Person> {
  const userId = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, label, `${label}-${userId.slice(0, 8)}@billing.example`, NOW(), NOW())
    .run();
  return { userId };
}
async function join(who: Person, orgId: string, role: string) {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, who.userId, role, NOW())
    .run();
}
const setRole = (who: Person, orgId: string, role: string) =>
  env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, who.userId, orgId).run();

async function owner<T>(work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: SHARED_OWNER_URL });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

interface Company {
  orgId: string;
  admin: Person;
  member: Person;
  customer: string;
}
async function newCompany(plan?: "pro" | "team"): Promise<Company> {
  const orgId = `bill-${crypto.randomUUID().slice(0, 12)}`;
  const customer = `buyer@${orgId}.example`;
  await owner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Hardware')", [orgId]);
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Billing Buyer', $2, 'Multan')", [orgId, customer]);
    await db.query("INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, 'Widget', category_id, 100 FROM categories WHERE org_id = $1", [orgId]);
    if (plan) await db.query("INSERT INTO company_plan (org_id, plan, status) VALUES ($1, $2, 'active')", [orgId, plan]);
    await db.query("COMMIT");
  });
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)').bind(orgId, orgId, orgId, NOW()).run();
  const admin = await person("bill-admin");
  const member = await person("bill-member");
  await join(admin, orgId, "owner");
  await join(member, orgId, "member");
  return { orgId, admin, member, customer };
}

const storedPlan = (orgId: string) => readPlan(SHARED_URL, { orgId });
const usageOf = (orgId: string) => companyUsageFor(env.COMPANY_USAGE, { orgId });
// The billing the server really uses: plans read from Neon, the real usage objects.
const realBilling = (overrides = {}) => testBilling({ planFor: (caller) => readPlan(SHARED_URL, caller), ...overrides });

// ---------- tool calls through the real MCP handler ----------

interface ToolResult {
  isError?: boolean;
  resultType?: string;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
}
function connectAs(company: Company, who: Person, role: Role, options: { queue?: ReturnType<typeof recordingQueue>; elicitUrl?: boolean } = {}) {
  const context = contextFor({ userId: who.userId, orgId: company.orgId, role });
  const queue = options.queue ?? recordingQueue();
  const services = { ...testServices(queue.queue), billing: realBilling() };
  const handler = createMcpHandler(() => createServer(env.DB, SHARED_URL, context, services), { route: "/mcp" });
  const meta = options.elicitUrl
    ? {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "billing-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
      }
    : undefined;
  async function raw(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(meta ? { "mcp-method": "tools/call", "mcp-name": name, "mcp-protocol-version": "2026-07-28" } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }),
      }),
    );
    const body = await response.text();
    const json = body.startsWith("{") ? body : (body.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? body);
    const parsed = JSON.parse(json) as { result?: ToolResult; error?: { message: string } };
    if (!parsed.result) throw new Error(`${name}: ${parsed.error?.message}`);
    return parsed.result;
  }
  const tool = (name: string, args: Record<string, unknown> = {}) => confirmedCall((confirmedArgs) => raw(name, confirmedArgs), args);
  return { tool, raw, sent: queue.sent };
}
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

// ---------- Stripe, played by the test ----------

async function webhook(event: Record<string, unknown>, options: { secret?: string; signedAt?: number } = {}) {
  const raw = JSON.stringify(event);
  const now = Math.floor(Date.now() / 1000);
  const signature = await signStripePayload(raw, options.secret ?? WEBHOOK_SECRET, options.signedAt ?? now);
  const request = new Request("https://example.com/stripe/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: raw });
  return processStripeWebhook(request, { webhookSecret: WEBHOOK_SECRET, prices: PRICES, billingDb: SHARED_URL, usage: env.COMPANY_USAGE });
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

// Opens an upgrade link the way a browser would, with Stripe's API played by a fake: it records the session.
async function openUpgradeLink(company: Company, who: Person, plan: "pro" | "team" = "pro", ticket?: string) {
  const token = ticket ?? (await mintCheckoutTicket(env.CONFIRMATION_KEY, { orgId: company.orgId, userId: who.userId }, plan, Math.floor(Date.now() / 1000)));
  const sessionId = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const calls: { body: string }[] = [];
  const result = await startCheckout(token, {
    db: env.DB,
    key: env.CONFIRMATION_KEY,
    secretKey: "sk_test_only_a_fake_for_tests",
    prices: PRICES,
    baseUrl: "http://localhost:8787",
    billingDb: SHARED_URL,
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
  const opened = await openUpgradeLink(company, company.admin, plan);
  expect(opened.result.kind).toBe("redirect");
  const subscription = subId();
  const delivered = await webhook(checkoutCompleted(opened.sessionId, subscription, Math.floor(Date.now() / 1000)));
  expect(delivered.outcome).toBe("applied");
  return { subscription, sessionId: opened.sessionId };
}

// ---------- the tests ----------

describe("plans and usage on every tool call", () => {
  it("a new company is on the free plan, and each call spends one unit (get_my_plan itself is free)", async () => {
    const company = await newCompany();
    const admin = connectAs(company, company.admin, "admin");
    const first = await admin.tool("get_my_plan");
    expect(first.structuredContent).toMatchObject({ plan: "free", used: 0, limit: PLANS.free.monthlyUnits, background: false });
    await admin.tool("list_my_companies");
    await admin.tool("list_my_companies");
    const after = await admin.tool("get_my_plan");
    expect(after.structuredContent).toMatchObject({ plan: "free", used: 2 });
    // An owner or admin gets upgrade links (to Pro and Team) that open the server's checkout page, outside the chat.
    const upgrades = after.structuredContent!.upgrades as { plan: string; url: string | null }[];
    expect(upgrades.map((u) => u.plan)).toEqual(["pro", "team"]);
    expect(upgrades[0]!.url).toMatch(/^http:\/\/localhost:8787\/billing\/checkout\?t=/);
  });

  it("twenty tool calls at once cannot go past the limit: the Durable Object counts them one at a time", async () => {
    const company = await newCompany();
    const limit = PLANS.free.monthlyUnits;
    // 185 units already used this month: 15 are left for 20 calls.
    const period = periodOf(new Date());
    expect(await usageOf(company.orgId).charge(limit - 15, period, Date.now(), { plan: "free", status: "active" })).toMatchObject({ kind: "ok" });
    const admin = connectAs(company, company.admin, "admin");
    const results = await Promise.all(Array.from({ length: 20 }, () => admin.tool("list_my_companies")));
    const passed = results.filter((r) => !r.isError);
    const refused = results.filter((r) => r.isError);
    expect(passed).toHaveLength(15);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(r.structuredContent).toMatchObject({ limit_reached: true, plan: "free", used: limit, limit });
      expect(textOf(r)).toMatch(/Monthly limit reached.*Nothing was done/);
      expect(textOf(r)).toMatch(/\/billing\/checkout\?t=/); // the admin gets the upgrade link
    }
    expect(await usageOf(company.orgId).used(period)).toBe(limit);
    // get_my_plan still works at the limit, so the company can see why and upgrade.
    expect((await admin.tool("get_my_plan")).isError).toBeFalsy();
  });

  it("a member at the limit is told to ask an owner or admin, with no upgrade link", async () => {
    const company = await newCompany();
    await usageOf(company.orgId).charge(PLANS.free.monthlyUnits, periodOf(new Date()), Date.now(), { plan: "free", status: "active" });
    const member = connectAs(company, company.member, "member");
    const refused = await member.tool("list_my_companies");
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/owner or admin/);
    expect(textOf(refused)).not.toMatch(/billing\/checkout/);
    expect(refused.structuredContent).toMatchObject({ upgrade_url: null });
  });

  it("one company's usage never counts against another's", async () => {
    const a = await newCompany();
    const b = await newCompany();
    await usageOf(a.orgId).charge(PLANS.free.monthlyUnits, periodOf(new Date()), Date.now(), { plan: "free", status: "active" });
    expect((await connectAs(a, a.admin, "admin").tool("list_my_companies")).isError).toBe(true);
    const bResult = await connectAs(b, b.admin, "admin").tool("list_my_companies");
    expect(bResult.isError).toBeFalsy();
    expect(await usageOf(b.orgId).used(periodOf(new Date()))).toBe(1);
  });

  it("background work is a paid feature: the free plan cannot start an import", async () => {
    const company = await newCompany();
    const admin = connectAs(company, company.admin, "admin");
    const result = await admin.tool("bulk_import_orders", { csv: `order_date,customer_email,product,quantity\n2026-12-01,${company.customer},Widget,1` });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/not part of the company's Free plan/);
    expect(admin.sent).toHaveLength(0);
  });

  it("a report that uses a large share of the month is confirmed first, and the form states the cost", async () => {
    const company = await newCompany("pro");
    const admin = connectAs(company, company.admin, "admin");
    const asked = await admin.raw("start_sales_report", { year: 2026 });
    expect(asked.structuredContent).toMatchObject({ confirmation: "needed", confirm_word: "YES" });
    expect(textOf(asked)).toMatch(/uses 250 of the company's 3,000 monthly units \(8% of the Pro plan/);
  });
});

describe("upgrading", () => {
  it("a member who is not an owner or admin cannot upgrade the company", async () => {
    const company = await newCompany();
    const member = connectAs(company, company.member, "member");
    const refused = await member.tool("upgrade_plan", { plan: "pro" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/Forbidden \(403\): only company admins can upgrade/);
    // And a link minted for them (or for an admin who was demoted since) is refused when it is opened.
    const opened = await openUpgradeLink(company, company.member);
    expect(opened.result).toMatchObject({ kind: "refused", status: 403 });
    expect(opened.calls).toHaveLength(0); // Stripe was never asked
  });

  it("an admin's upgrade link stops working once they are demoted, has an expiry, and cannot be changed", async () => {
    const company = await newCompany();
    const token = await mintCheckoutTicket(env.CONFIRMATION_KEY, { orgId: company.orgId, userId: company.admin.userId }, "pro", Math.floor(Date.now() / 1000));
    const other = await newCompany();
    // Swapping the company inside the ticket breaks the seal.
    const [payload, mac] = token.split(".");
    const forged = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")));
    forged.org = other.orgId;
    const forgedPayload = btoa(JSON.stringify(forged)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    expect((await openUpgradeLink(other, company.admin, "pro", `${forgedPayload}.${mac}`)).result).toMatchObject({ kind: "refused", status: 400 });
    const old = await mintCheckoutTicket(env.CONFIRMATION_KEY, { orgId: company.orgId, userId: company.admin.userId }, "pro", Math.floor(Date.now() / 1000) - 3600);
    expect((await openUpgradeLink(company, company.admin, "pro", old)).result).toMatchObject({ kind: "refused", status: 410 });
    await setRole(company.admin, company.orgId, "member");
    expect((await openUpgradeLink(company, company.admin, "pro", token)).result).toMatchObject({ kind: "refused", status: 403 });
  });

  it("an admin gets Stripe's page through a URL-mode elicitation, or a plain link without one; the plan is unchanged until Stripe says so", async () => {
    const company = await newCompany();
    const withUrl = connectAs(company, company.admin, "admin", { elicitUrl: true });
    const asked = await withUrl.raw("upgrade_plan", { plan: "team" });
    expect(asked.resultType).toBe("input_required");
    const request = Object.values(asked.inputRequests ?? {})[0]!;
    expect(request.params).toMatchObject({ mode: "url" });
    expect(String(request.params.url)).toMatch(/\/billing\/checkout\?t=/);
    const fallback = await connectAs(company, company.admin, "admin").tool("upgrade_plan", { plan: "team" });
    expect(fallback.structuredContent?.checkout_url).toMatch(/\/billing\/checkout\?t=/);
    expect(textOf(fallback)).toMatch(/NOT changed yet/);
    expect(await storedPlan(company.orgId)).toEqual({ plan: "free", status: "active" });
    // Opening the link records the session against THIS company before the browser goes to Stripe.
    const opened = await openUpgradeLink(company, company.admin, "team");
    expect(opened.result.kind).toBe("redirect");
    expect(opened.calls[0]!.body).toContain(`line_items%5B0%5D%5Bprice%5D=${PRICES.team}`);
    expect(await companyForStripe(SHARED_URL, "checkout", opened.sessionId)).toBe(company.orgId);
  });
});

describe("Stripe's webhook", () => {
  it("refuses a body without a valid signature, or with an old one", async () => {
    const company = await newCompany();
    const opened = await openUpgradeLink(company, company.admin);
    const event = checkoutCompleted(opened.sessionId, subId(), Math.floor(Date.now() / 1000));
    expect((await webhook(event, { secret: "whsec_someone_else" })).status).toBe(400);
    expect((await webhook(event, { signedAt: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(400);
    expect(await storedPlan(company.orgId)).toEqual({ plan: "free", status: "active" });
    expect(await verifyStripeSignature("{}", null, WEBHOOK_SECRET, 0)).toBe(false);
  });

  it("a session recorded against company A cannot change company B's plan, even when its metadata names B", async () => {
    const a = await newCompany();
    const b = await newCompany();
    const opened = await openUpgradeLink(a, a.admin, "team");
    const delivered = await webhook(checkoutCompleted(opened.sessionId, subId(), Math.floor(Date.now() / 1000), { org_id: b.orgId }));
    expect(delivered).toMatchObject({ status: 200, outcome: "applied", orgId: a.orgId });
    expect(await storedPlan(a.orgId)).toEqual({ plan: "team", status: "active" });
    expect(await storedPlan(b.orgId)).toEqual({ plan: "free", status: "active" });
    // A session this server never recorded changes nothing at all, whatever it names.
    const unknown = await webhook(checkoutCompleted("cs_test_neverrecorded123", subId(), Math.floor(Date.now() / 1000), { org_id: b.orgId }));
    expect(unknown).toMatchObject({ status: 200, outcome: "unknown_company" });
    expect(await storedPlan(b.orgId)).toEqual({ plan: "free", status: "active" });
  });

  it("the same event delivered twice changes the plan once", async () => {
    const company = await newCompany();
    const opened = await openUpgradeLink(company, company.admin);
    const event = checkoutCompleted(opened.sessionId, subId(), Math.floor(Date.now() / 1000));
    const [first, second] = await Promise.all([webhook(event), webhook(event)]);
    expect([first.outcome, second.outcome].sort()).toEqual(["applied", "duplicate"]);
    const third = await webhook(event);
    expect(third.outcome).toBe("duplicate");
    const rows = await owner(async (db) => (await db.query("SELECT outcome FROM billing_events WHERE org_id = $1", [company.orgId])).rows);
    expect(rows).toEqual([{ outcome: "applied" }]);
  });

  it("an older event arriving after a newer one does not undo it", async () => {
    const company = await newCompany();
    const { subscription } = await upgrade(company, "pro");
    const now = Math.floor(Date.now() / 1000);
    // The cancellation (newer) arrives first; then a late update from before it (older) says the plan is active.
    expect((await webhook(subscriptionEvent("customer.subscription.deleted", subscription, now + 20))).outcome).toBe("applied");
    expect((await webhook(subscriptionEvent("customer.subscription.updated", subscription, now + 10, PRICES.team))).outcome).toBe("older");
    expect(await storedPlan(company.orgId)).toEqual({ plan: "free", status: "canceled" });
  });

  it("an upgrade raises the limit on the next call, and a cancellation lowers it again", async () => {
    const company = await newCompany();
    const admin = connectAs(company, company.admin, "admin");
    await usageOf(company.orgId).charge(PLANS.free.monthlyUnits, periodOf(new Date()), Date.now(), { plan: "free", status: "active" });
    expect((await admin.tool("list_my_companies")).isError).toBe(true);
    const { subscription } = await upgrade(company, "pro");
    // The webhook told the usage object to forget its copy of the plan, so this call reads Pro from Neon.
    expect((await admin.tool("list_my_companies")).isError).toBeFalsy();
    expect((await admin.tool("get_my_plan")).structuredContent).toMatchObject({ plan: "pro", limit: PLANS.pro.monthlyUnits, background: true });
    await webhook(subscriptionEvent("customer.subscription.deleted", subscription, Math.floor(Date.now() / 1000) + 5));
    expect((await admin.tool("list_my_companies")).isError).toBe(true);
  });
});

describe("a cancellation stops queued work", () => {
  it("an import queued on the Pro plan stops at its next batch once the subscription is cancelled", async () => {
    const company = await newCompany();
    const { subscription } = await upgrade(company, "pro");
    const queue = recordingQueue();
    const admin = connectAs(company, company.admin, "admin", { queue });
    const started = await admin.tool("bulk_import_orders", { csv: `order_date,customer_email,product,quantity\n2026-12-01,${company.customer},Widget,2` });
    expect(started.isError).toBeFalsy();
    expect(queue.sent).toHaveLength(1);
    // Stripe cancels the subscription while the batch waits in the queue.
    await webhook(subscriptionEvent("customer.subscription.deleted", subscription, Math.floor(Date.now() / 1000) + 5));
    expect(await backgroundRefusal(BINDINGS, company.orgId)).toBe(PLAN_ENDED_REASON);
    const batch = createMessageBatch(ORDER_IMPORTS_QUEUE, [
      { id: "m1", timestamp: new Date(), body: queue.sent[0], attempts: 1 },
    ]);
    const ctx = createExecutionContext();
    await handleQueue(batch, { db: env.DB, bindings: BINDINGS });
    await getQueueResult(batch, ctx);
    const row = await owner(
      async (db) =>
        (await db.query("SELECT status, stopped_reason FROM imports WHERE org_id = $1 AND import_id = $2", [company.orgId, started.structuredContent!.import_id]))
          .rows[0],
    );
    expect(row).toEqual({ status: "refused", stopped_reason: PLAN_ENDED_REASON });
    const orders = await owner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company.orgId])).rows[0]);
    expect(orders).toEqual({ n: 0 });
  });

  it("a report run checks the same plan before it saves its draft", async () => {
    const company = await newCompany("team");
    expect(await backgroundRefusal(BINDINGS, company.orgId)).toBeNull();
    await owner((db) => db.query("UPDATE company_plan SET status = 'canceled', plan = 'free' WHERE org_id = $1", [company.orgId]));
    expect(await backgroundRefusal(BINDINGS, company.orgId)).toBe(PLAN_ENDED_REASON);
  });
});
