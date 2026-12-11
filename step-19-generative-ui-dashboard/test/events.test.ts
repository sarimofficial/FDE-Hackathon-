// Step 15: events, through the real MCP handler, the real outbox in Postgres, the real CompanyEvents objects
// and the real queue consumer (with a recording queue and a fake internet standing in for Cloudflare's queue
// and the subscribers' webhook endpoints).
//
//  - The outbox: an event is written in the same transaction as its order (a rollback writes none), is
//    published after the commit, and a failed publish is picked up by the sweep; sales.threshold_reached fires
//    once per month and target.
//  - Tenant isolation: an event is delivered only to subscribers in its own company (shared and dedicated
//    tiers), a message pointing at another company's event delivers nothing, poll and list_recent_events show
//    only the caller's company, and a cursor made for one company is refused for another.
//  - Duplicates: the same message twice (or a retry after a failure) sends the event to a subscriber once.
//  - Authority at run time: a subscriber removed from the company gets nothing more.
//  - Our own webhook URL check: https only, no private or local hosts (in any spelling), no redirects followed,
//    and a verification challenge before a subscription is stored.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { companyEventsFor } from "../src/events/company-events";
import { deliverEvent, type EventDeps } from "../src/events/consumer";
import { EVENTS_EXTENSION_ID } from "../src/events/methods";
import { encodeEventCursor, recordOrderEvents } from "../src/events/outbox";
import { type EventMessage, sweepUnpublished } from "../src/events/publish";
import { isPrivateAddress, signature } from "../src/events/webhook";
import type { Role } from "../src/identity";
import { createServer } from "../src/server";
import { salesDatabaseFor } from "../src/tenancy/router";
import { forTenant } from "../src/tenant";
import { confirmedCall, contextFor, fakeInternet, recordingEventsQueue, testServices } from "./context";
import { OTHER_EVENT_CUSTOMER, OTHER_EVENT_ORDER } from "./fixtures";

vi.setConfig({ testTimeout: 120_000 });

const SHARED_URL = inject("testDatabaseUrl");
const SHARED_OWNER_URL = inject("testOwnerUrl");
const ENTERPRISE_URL = inject("testEnterpriseUrl");
const ENTERPRISE_OWNER_URL = inject("testEnterpriseOwnerUrl");
const BINDINGS = { HYPERDRIVE: { connectionString: SHARED_URL }, HYPERDRIVE_ENTERPRISE: { connectionString: ENTERPRISE_URL } };
const NOW = () => new Date().toISOString();

// ---------- companies and people (test D1 and test Postgres) ----------

interface Person {
  userId: string;
}
async function person(label: string): Promise<Person> {
  const userId = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, label, `${label}-${userId.slice(0, 8)}@events.example`, NOW(), NOW())
    .run();
  return { userId };
}
const join = (who: Person, orgId: string, role: Role) =>
  env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, who.userId, role, NOW())
    .run();
const leave = (who: Person, orgId: string) => env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(who.userId, orgId).run();

async function owner<T>(url: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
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
  customer: string;
  dedicated: boolean;
}

// A fresh company with one customer ("Event Buyer", Quetta) and two products (Widget 100, Gadget 250.50), and
// one admin. Each test makes its own, so no test shares order numbers, events or subscriptions with another.
async function newCompany({ dedicated = false }: { dedicated?: boolean } = {}): Promise<Company> {
  const orgId = `evt-${crypto.randomUUID().slice(0, 12)}`;
  const customer = `buyer@${orgId}.example`;
  await owner(dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL, async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Hardware')", [orgId]);
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Event Buyer', $2, 'Quetta')", [orgId, customer]);
    await db.query(
      `INSERT INTO products (org_id, name, category_id, list_price)
       SELECT $1, p.name, c.category_id, p.price FROM categories c, (VALUES ('Widget', 100.00), ('Gadget', 250.50)) AS p(name, price)
       WHERE c.org_id = $1`,
      [orgId],
    );
    await db.query("COMMIT");
  });
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)').bind(orgId, `Events ${orgId}`, orgId, NOW()).run();
  if (dedicated) {
    await env.DB.prepare('INSERT INTO "tenant" ("organizationId", "tier", "databaseBinding", "createdAt") VALUES (?, ?, ?, ?)')
      .bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", NOW())
      .run();
  }
  const admin = await person("events-admin");
  await join(admin, orgId, "admin");
  return { orgId, admin, customer, dedicated };
}

type EventRow = { seq: number; event_id: string; name: string; data: Record<string, unknown>; envelope: Record<string, string>; published_at: Date | null };
const eventsOf = (company: Company) =>
  owner(company.dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL, async (db) =>
    (await db.query<EventRow>("SELECT seq, event_id::text AS event_id, name, data, envelope, published_at FROM events WHERE org_id = $1 ORDER BY seq", [company.orgId])).rows,
  );

// ---------- talking to the server as one person ----------

type Reply<T> = { result?: T; error?: { code: number; message: string; data?: Record<string, unknown> } };
type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

let nextId = 1;
function connect(company: Company, who: Person, role: Role, options: { queue?: ReturnType<typeof recordingEventsQueue>; internet?: ReturnType<typeof fakeInternet> } = {}) {
  const queue = options.queue ?? recordingEventsQueue();
  const internet = options.internet ?? fakeInternet();
  const context = contextFor({ userId: who.userId, orgId: company.orgId, role }, company.dedicated ? { tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" } : {});
  const route = salesDatabaseFor(BINDINGS, context);
  if (!route.ok) throw new Error(route.message);
  const handler = createMcpHandler(
    () => createServer(env.DB, route.connectionString, context, testServices(undefined, undefined, { eventsQueue: queue.queue, webhook: internet.webhook })),
    { route: "/mcp" },
  );
  async function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<Reply<T>> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.name === "string" && method !== "events/list" ? { "mcp-name": params.name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "events-test", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS_EXTENSION_ID]: {} } },
            },
          },
        }),
      }),
    );
    const body = await response.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json) as Reply<T>;
  }
  const rawTool = async (name: string, args: Record<string, unknown> = {}) => (await rpc<ToolResult>("tools/call", { name, arguments: args })).result!;
  // Step 16: changing a saved playbook target asks for REPLACE first; these tests confirm it as the person would.
  const tool = (name: string, args: Record<string, unknown> = {}) => confirmedCall((a) => rawTool(name, a), args);
  const order = (items: { product: string; quantity: number }[]) => tool("create_order", { customer_email: company.customer, items });
  return { context, rpc, tool, order, queue, internet };
}

const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
const subscribe = (me: ReturnType<typeof connect>, url: string, name = "order.created", args: Record<string, unknown> = {}, key = secret()) =>
  me.rpc<{ id: string; refreshBefore: string; cursor: string; truncated: boolean }>("events/subscribe", {
    name,
    arguments: args,
    delivery: { mode: "webhook", url, secret: key },
    cursor: null,
  });

const depsWith = (internet: ReturnType<typeof fakeInternet>): EventDeps => ({ db: env.DB, bindings: BINDINGS, companyEvents: env.COMPANY_EVENTS, webhook: internet.webhook });
const eventPosts = (internet: ReturnType<typeof fakeInternet>, url: string) =>
  internet.posted.filter((post) => post.url === url && (JSON.parse(post.body) as { type?: string }).type !== "verification");

// ---------- the outbox ----------

describe("the outbox: each event is written with its order, in the same transaction", () => {
  it("create_order writes order.created with the order, publishes it, and keeps personal data out of it", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "admin");
    const created = await me.order([{ product: "Widget", quantity: 2 }]);
    expect(created.isError, created.content[0]!.text).toBeFalsy();
    const rows = await eventsOf(c);
    expect(rows).toHaveLength(1);
    const [event] = rows;
    expect(event!.name).toBe("order.created");
    expect(event!.seq).toBe(1);
    expect(event!.data).toEqual({ order_no: "SO-1000", order_date: created.structuredContent!.order_date, customer_name: "Event Buyer", lines: 1, total: 200, currency: "PKR" });
    // Small and without personal data: no email and no city.
    expect(JSON.stringify(event!.data)).not.toContain(c.customer);
    expect(JSON.stringify(event!.data)).not.toContain("Quetta");
    // The tenant envelope of the request that caused it.
    expect(event!.envelope).toMatchObject({ orgId: c.orgId, userId: c.admin.userId });
    // Published after the commit: one queue message with the event's ID and the envelope, and the row marked.
    expect(me.queue.sent).toEqual([{ envelope: expect.objectContaining({ orgId: c.orgId, userId: c.admin.userId }), event_id: event!.event_id }]);
    expect(event!.published_at).not.toBeNull();
  });

  it("an order that is not saved writes and sends no event, and a rollback after the event was written removes it too", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "admin");
    const refused = await me.order([{ product: "No Such Product", quantity: 1 }]);
    expect(refused.isError).toBe(true);
    expect(await eventsOf(c)).toEqual([]);
    expect(me.queue.sent).toEqual([]);
    // The event row is written, then something later in the same transaction fails: both are rolled back.
    const envelope = { orgId: c.orgId, userId: c.admin.userId, requestId: "rollback-test" };
    await expect(
      forTenant(
        SHARED_URL,
        { orgId: c.orgId },
        async (pg) => {
          const written = await recordOrderEvents(pg, envelope, { order_no: "SO-9999", order_date: "2026-12-01", customer: "Event Buyer", lines: [{}], total: 100 }, "PKR");
          expect(written).toHaveLength(1);
          throw new Error("something after the event failed");
        },
        { readOnly: false },
      ),
    ).rejects.toThrow("something after the event failed");
    expect(await eventsOf(c)).toEqual([]);
  });

  it("a failed queue send loses nothing: the order is saved, the event waits in the outbox, and the sweep publishes it", async () => {
    const c = await newCompany();
    const down = connect(c, c.admin, "admin", { queue: recordingEventsQueue(new Error("queue unreachable")) });
    const created = await down.order([{ product: "Gadget", quantity: 1 }]);
    // The tool still answers: the order IS saved.
    expect(created.isError, created.content[0]!.text).toBeFalsy();
    const [waiting] = await eventsOf(c);
    expect(waiting!.published_at).toBeNull();

    const queue = recordingEventsQueue();
    const report = await sweepUnpublished({ db: env.DB, bindings: BINDINGS, queue: queue.queue, olderThanSeconds: 0 });
    expect(report.failed).toEqual([]);
    expect(queue.sent).toContainEqual({ envelope: expect.objectContaining({ orgId: c.orgId }), event_id: waiting!.event_id });
    expect((await eventsOf(c))[0]!.published_at).not.toBeNull();
    // Step 16 (SECURITY.md row 6): the sweep has no person behind it, so its audit row names its service identity.
    const swept = await owner(c.dedicated ? ENTERPRISE_OWNER_URL : SHARED_OWNER_URL, async (db) =>
      (await db.query("SELECT actor_kind, actor, client_id, tool, outcome FROM public.audit_log WHERE org_id = $1 AND tool = 'events.sweep'", [c.orgId])).rows,
    );
    expect(swept).toContainEqual({ actor_kind: "service", actor: "outbox-sweep", client_id: null, tool: "events.sweep", outcome: "ok" });
    // Published once: the next sweep sends it no more.
    const again = recordingEventsQueue();
    await sweepUnpublished({ db: env.DB, bindings: BINDINGS, queue: again.queue, olderThanSeconds: 0 });
    expect(again.sent.filter((message) => message.event_id === waiting!.event_id)).toEqual([]);
  });

  it("sales.threshold_reached fires when an order takes the month to the playbook target, once per month and target", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "admin");
    expect((await me.tool("update_company_playbook", { monthly_sales_target: 300 })).isError).toBeFalsy();

    const first = await me.order([{ product: "Widget", quantity: 2 }]); // the month: 200
    expect(first.content[0]!.text).not.toContain("monthly target");
    const crossing = await me.order([{ product: "Widget", quantity: 1 }]); // 300: reached
    // The event-to-action flow, in the tool's own answer: the next step is a chart widget or a report task.
    expect(crossing.content[0]!.text).toContain("past the monthly target of PKR 300");
    expect(crossing.content[0]!.text).toContain("generate_sales_report");
    expect(crossing.content[0]!.text).toContain("get_sales_summary");
    await me.order([{ product: "Widget", quantity: 1 }]); // 400: already announced this month

    let rows = await eventsOf(c);
    expect(rows.map((row) => row.name)).toEqual(["order.created", "order.created", "sales.threshold_reached", "order.created"]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    const reached = rows.find((row) => row.name === "sales.threshold_reached")!;
    expect(reached.data).toMatchObject({ total: 300, threshold: 300, currency: "PKR", order_no: "SO-1001" });
    expect(reached.data.month).toMatch(/^\d{4}-\d{2}$/);

    // A new target is a new threshold: announced once too.
    await me.tool("update_company_playbook", { monthly_sales_target: 500 });
    await me.order([{ product: "Gadget", quantity: 1 }]); // 650.50
    rows = await eventsOf(c);
    expect(rows.filter((row) => row.name === "sales.threshold_reached").map((row) => row.data.threshold)).toEqual([300, 500]);
  });
});

// ---------- delivery ----------

describe("delivery by webhook: only inside the company, at most once per subscriber", () => {
  it("delivers an event only to subscribers in its own company, on the shared and the dedicated tier", async () => {
    const A = await newCompany();
    const B = await newCompany({ dedicated: true });
    const internet = fakeInternet();
    const a = connect(A, A.admin, "admin", { internet });
    const b = connect(B, B.admin, "admin", { internet });
    const urlA = "https://hooks.company-a.example/stockroom";
    const urlB = "https://hooks.company-b.example/stockroom";
    const keyA = secret();
    const subA = await subscribe(a, urlA, "order.created", {}, keyA);
    expect(subA.error, JSON.stringify(subA.error)).toBeUndefined();
    expect(subA.result!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(subA.result!.refreshBefore)).toBeGreaterThan(Date.now());
    expect((await subscribe(b, urlB)).error).toBeUndefined();
    // Each endpoint was asked to prove it wants the events before its subscription was stored.
    expect(internet.posted.map((post) => [post.url, (JSON.parse(post.body) as { type: string }).type])).toEqual([
      [urlA, "verification"],
      [urlB, "verification"],
    ]);

    await a.order([{ product: "Widget", quantity: 1 }]);
    const outcome = await deliverEvent(a.queue.sent[0], depsWith(internet));
    expect(outcome).toMatchObject({ kind: "ack" });
    expect(outcome.note).toContain("1 delivered");
    expect(eventPosts(internet, urlB)).toEqual([]);
    const [post] = eventPosts(internet, urlA);
    const body = JSON.parse(post!.body) as { eventId: string; name: string; data: { order_no: string; customer_name: string }; cursor: string };
    expect(body).toMatchObject({ name: "order.created", data: { order_no: "SO-1000", customer_name: "Event Buyer" } });
    // Signed with A's secret (Standard Webhooks), never followed through a redirect, and the webhook-id is the event ID.
    expect(post!.headers["webhook-id"]).toBe(body.eventId);
    expect(post!.headers["webhook-signature"]).toBe(await signature(keyA, body.eventId, Number(post!.headers["webhook-timestamp"]), post!.body));
    expect(post!.headers["x-mcp-subscription-id"]).toBe(subA.result!.id);
    expect(post!.redirect).toBe("manual");

    // B's order reaches B's subscriber only.
    await b.order([{ product: "Gadget", quantity: 1 }]);
    await deliverEvent(b.queue.sent[0], depsWith(internet));
    expect(eventPosts(internet, urlB)).toHaveLength(1);
    expect(eventPosts(internet, urlA)).toHaveLength(1);

    // A message that names A's event with B's envelope finds nothing in B's outbox, and sends nothing.
    const forged: EventMessage = { envelope: { ...b.queue.sent[0]!.envelope }, event_id: a.queue.sent[0]!.event_id };
    const refused = await deliverEvent(forged, depsWith(internet));
    expect(refused).toEqual({ kind: "ack", note: "dropped: no such event in this company" });
    expect(internet.posted.filter((p) => JSON.parse(p.body).type !== "verification")).toHaveLength(2);
  });

  it("ignores a duplicate delivery: the same message twice, or a retry, sends the event to a subscriber once", async () => {
    const c = await newCompany();
    let failNext = true;
    const internet = fakeInternet({
      answer: (posted) => {
        const parsed = JSON.parse(posted.body) as { type?: string; challenge?: string };
        if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
        if (failNext) {
          failNext = false;
          return new Response("busy", { status: 503 });
        }
        return new Response(null, { status: 204 });
      },
    });
    const me = connect(c, c.admin, "admin", { internet });
    const url = "https://hooks.dupes.example/in";
    await subscribe(me, url);
    await me.order([{ product: "Widget", quantity: 1 }]);
    const message = me.queue.sent[0];

    // 1st attempt: the receiver answers 503, so the message is retried and nothing is recorded as sent.
    expect(await deliverEvent(message, depsWith(internet))).toMatchObject({ kind: "retry" });
    // 2nd attempt: delivered.
    expect((await deliverEvent(message, depsWith(internet))).note).toContain("1 delivered");
    // The same message again (a queue delivers at least once), and the sweep's copy: ignored.
    const third = await deliverEvent(message, depsWith(internet));
    expect(third.kind).toBe("ack");
    expect(third.note).toContain("1 duplicate(s) ignored");
    expect(third.note).toContain("0 delivered");
    await deliverEvent({ ...message!, envelope: { ...message!.envelope, requestId: "outbox-sweep" } }, depsWith(internet));
    const posts = eventPosts(internet, url);
    // Two attempts reached the receiver (the 503 and the success), with the same webhook-id, and only one succeeded.
    expect(posts).toHaveLength(2);
    expect(new Set(posts.map((post) => post.headers["webhook-id"])).size).toBe(1);
  });

  it("re-checks the subscriber at delivery time: someone removed from the company gets nothing more", async () => {
    const c = await newCompany();
    const colleague = await person("events-colleague");
    await join(colleague, c.orgId, "member");
    const internet = fakeInternet();
    const me = connect(c, c.admin, "admin", { internet });
    const them = connect(c, colleague, "member", { internet });
    const theirUrl = "https://hooks.colleague.example/in";
    expect((await subscribe(them, theirUrl)).error).toBeUndefined();
    await leave(colleague, c.orgId);

    await me.order([{ product: "Widget", quantity: 1 }]);
    const outcome = await deliverEvent(me.queue.sent[0], depsWith(internet));
    expect(outcome.note).toContain("1 subscription(s) removed");
    expect(eventPosts(internet, theirUrl)).toEqual([]);
    // The subscription is gone from the company's object.
    expect(await companyEventsFor(env.COMPANY_EVENTS, c).active("order.created")).toEqual([]);
  });

  it("only sends a subscriber the events its arguments ask for", async () => {
    const c = await newCompany();
    const internet = fakeInternet();
    const me = connect(c, c.admin, "admin", { internet });
    const url = "https://hooks.big-orders.example/in";
    expect((await subscribe(me, url, "order.created", { min_total: 250 })).error).toBeUndefined();
    await me.order([{ product: "Widget", quantity: 1 }]); // 100: not for this subscriber
    await me.order([{ product: "Gadget", quantity: 1 }]); // 250.50
    for (const message of me.queue.sent) await deliverEvent(message, depsWith(internet));
    expect(eventPosts(internet, url).map((post) => (JSON.parse(post.body) as { data: { total: number } }).data.total)).toEqual([250.5]);
  });

  it("ends a subscription whose receiver answers 410, and never follows a redirect", async () => {
    const c = await newCompany();
    const internet = fakeInternet({
      answer: (posted) => {
        const parsed = JSON.parse(posted.body) as { type?: string; challenge?: string };
        if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
        if (posted.url.endsWith("/gone")) return new Response(null, { status: 410 });
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
      },
    });
    const me = connect(c, c.admin, "admin", { internet });
    await subscribe(me, "https://hooks.example.org/gone");
    await subscribe(me, "https://hooks.example.org/moved");
    await me.order([{ product: "Widget", quantity: 1 }]);
    const outcome = await deliverEvent(me.queue.sent[0], depsWith(internet));
    expect(outcome.kind).toBe("ack"); // neither is worth retrying
    expect(outcome.note).toContain("1 subscription(s) removed");
    expect(outcome.note).toContain("1 given up");
    // The redirect's target was never requested.
    expect(internet.posted.some((post) => post.url.includes("169.254"))).toBe(false);
    expect((await companyEventsFor(env.COMPANY_EVENTS, c).active("order.created")).map((s) => s.url)).toEqual(["https://hooks.example.org/moved"]);
  });
});

// ---------- events/subscribe: the URL check, the challenge, who may change what ----------

describe("events/subscribe and events/unsubscribe", () => {
  it("refuses webhook URLs that are not https or point to a private, local or reserved address, in any spelling", async () => {
    const c = await newCompany();
    const internet = fakeInternet({ addresses: { "rebind.example.com": ["10.1.2.3"], "six.example.com": ["2606:4700::1111", "fd00::1"] } });
    const me = connect(c, c.admin, "admin", { internet });
    const bad = [
      "http://hooks.example.com/in", // not https
      "https://localhost/in",
      "https://api.localhost/in",
      "https://printer.local/in",
      "https://intranet/in", // a single-label name
      "https://127.0.0.1/in",
      "https://2130706433/in", // 127.0.0.1 written as one number
      "https://0x7f.1/in", // and in hex
      "https://10.0.0.5/in",
      "https://172.20.1.1/in",
      "https://192.168.1.10/in",
      "https://169.254.169.254/latest/meta-data", // cloud metadata
      "https://100.64.0.1/in",
      "https://[::1]/in",
      "https://[::ffff:127.0.0.1]/in",
      "https://[fe80::1]/in",
      "https://user:password@hooks.example.com/in",
      "https://hooks.example.com:8443/in",
      "https://rebind.example.com/in", // a public-looking name that resolves to a private address
      "https://six.example.com/in", // one of its addresses is private
      "not a url",
    ];
    // Step 16: events/subscribe takes a write slot (20 a minute per person), so a second admin, of a second
    // company on the same fake internet, tries the URLs after the first 20. Otherwise the 21st answer would be
    // the rate limit (-32000), not the URL check.
    const c2 = await newCompany();
    const other = connect(c2, c2.admin, "admin", { internet });
    for (const [index, url] of bad.entries()) {
      const reply = await subscribe(index < 20 ? me : other, url);
      expect(reply.error?.code, url).toBe(-32602);
    }
    // Nothing was ever sent to any of them, not even a verification request.
    expect(internet.posted).toEqual([]);
    expect(await companyEventsFor(env.COMPANY_EVENTS, c).active("order.created")).toEqual([]);
    expect(await companyEventsFor(env.COMPANY_EVENTS, c2).active("order.created")).toEqual([]);
    // The address rules themselves.
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(address), address).toBe(false);
    for (const address of ["0.0.0.0", "127.1.2.3", "::", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "fc00::1", "ff02::1", "224.0.0.1", "garbage"]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it("refuses a bad secret, an unknown event, unknown arguments and push delivery, with the extension's error codes", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "admin");
    const url = "https://hooks.example.com/in";
    expect((await subscribe(me, url, "order.created", {}, "not-a-secret")).error?.code).toBe(-32602);
    expect((await subscribe(me, url, "order.created", {}, `whsec_${btoa("too short")}`)).error?.code).toBe(-32602);
    const unknown = await subscribe(me, url, "order.deleted");
    expect(unknown.error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await subscribe(me, url, "order.created", { org_id: "someone-else" })).error?.code).toBe(-32602);
    const push = await me.rpc("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "push", url, secret: secret() } });
    expect(push.error?.code).toBe(-32026);
  });

  it("stores nothing when the endpoint does not echo the verification challenge (-32027)", async () => {
    const c = await newCompany();
    const internet = fakeInternet({ answer: () => Response.json({ challenge: "not-the-one-we-sent" }) });
    const me = connect(c, c.admin, "admin", { internet });
    const reply = await subscribe(me, "https://hooks.stranger.example/in");
    expect(reply.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    expect(await companyEventsFor(env.COMPANY_EVENTS, c).active("order.created")).toEqual([]);
  });

  it("refreshes a subscription without asking again, and only its owner can remove it", async () => {
    const c = await newCompany();
    const colleague = await person("events-colleague");
    await join(colleague, c.orgId, "admin");
    const internet = fakeInternet();
    const me = connect(c, c.admin, "admin", { internet });
    const them = connect(c, colleague, "admin", { internet });
    const url = "https://hooks.mine.example/in";
    const first = await subscribe(me, url);
    const refreshed = await subscribe(me, url);
    expect(refreshed.result!.id).toBe(first.result!.id);
    expect(internet.posted).toHaveLength(1); // one verification, for the new subscription only

    // A colleague (even an admin) cannot remove my subscription: it is not theirs.
    const notTheirs = await them.rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } });
    expect(notTheirs.error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
    expect(await me.rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } })).toMatchObject({ result: {} });
    expect((await me.rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } })).error?.code).toBe(-32023);

    await me.order([{ product: "Widget", quantity: 1 }]);
    await deliverEvent(me.queue.sent[0], depsWith(internet));
    expect(eventPosts(internet, url)).toEqual([]);
  });

  it("keeps each company's subscriptions in its own object", async () => {
    const A = await newCompany();
    const B = await newCompany();
    const internet = fakeInternet();
    await subscribe(connect(A, A.admin, "admin", { internet }), "https://hooks.a.example/in");
    expect((await companyEventsFor(env.COMPANY_EVENTS, A).active("order.created")).map((s) => s.url)).toEqual(["https://hooks.a.example/in"]);
    expect(await companyEventsFor(env.COMPANY_EVENTS, B).active("order.created")).toEqual([]);
  });
});

// ---------- poll, list and the fallback tool ----------

describe("events/list, events/poll and list_recent_events: the caller's company only", () => {
  it("lists the two events with their schemas, delivery by poll and webhook, and advertises the extension", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "member");
    const { events } = (await me.rpc<{ events: { name: string; delivery: string[]; description: string; inputSchema: { additionalProperties?: boolean }; payloadSchema: { properties: Record<string, unknown> } }[] }>("events/list")).result!;
    expect(events.map((event) => event.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const event of events) {
      expect(event.delivery).toEqual(["poll", "webhook"]);
      expect(event.inputSchema.additionalProperties).toBe(false);
    }
    // No personal data in the payload's shape, and each description names the next tool to call.
    expect(Object.keys(events[0]!.payloadSchema.properties).sort()).toEqual(["currency", "customer_name", "lines", "order_date", "order_no", "total"]);
    expect(events[0]!.description).toContain("list_orders");
    expect(events[1]!.description).toContain("generate_sales_report");
    const discover = await me.rpc<{ capabilities: { extensions?: Record<string, unknown> } }>("server/discover");
    expect(discover.result?.capabilities.extensions).toHaveProperty([EVENTS_EXTENSION_ID]);
  });

  it("polls from now, then returns each new event once, in order, and filters by the arguments", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "admin");
    type Poll = { events: { eventId: string; name: string; data: { total: number } }[]; cursor: string; hasMore: boolean; truncated: boolean; nextPollMs: number };
    const start = (await me.rpc<Poll>("events/poll", { name: "order.created", arguments: {}, cursor: null })).result!;
    expect(start.events).toEqual([]);
    await me.order([{ product: "Widget", quantity: 1 }]);
    await me.order([{ product: "Gadget", quantity: 1 }]);
    const page = (await me.rpc<Poll>("events/poll", { name: "order.created", arguments: {}, cursor: start.cursor })).result!;
    expect(page.events.map((event) => event.data.total)).toEqual([100, 250.5]);
    expect(page.hasMore).toBe(false);
    expect(page.nextPollMs).toBeGreaterThan(0);
    const next = (await me.rpc<Poll>("events/poll", { name: "order.created", arguments: {}, cursor: page.cursor })).result!;
    expect(next.events).toEqual([]);
    const big = (await me.rpc<Poll>("events/poll", { name: "order.created", arguments: { min_total: 200 }, cursor: start.cursor })).result!;
    expect(big.events.map((event) => event.data.total)).toEqual([250.5]);
    const one = (await me.rpc<Poll>("events/poll", { name: "order.created", arguments: {}, cursor: start.cursor, maxEvents: 1 })).result!;
    expect(one.events).toHaveLength(1);
    expect(one.hasMore).toBe(true);
  });

  it("never shows one company's events to another, and refuses another company's cursor", async () => {
    const A = await newCompany();
    const B = await newCompany({ dedicated: true });
    const a = connect(A, A.admin, "admin");
    const b = connect(B, B.admin, "admin");
    await a.order([{ product: "Widget", quantity: 3 }]);
    await b.order([{ product: "Gadget", quantity: 1 }]);

    // A cursor A was given is refused for B, even for the same position.
    const fromStartA = await encodeEventCursor(A.orgId, 0);
    const forged = await b.rpc("events/poll", { name: "order.created", arguments: {}, cursor: fromStartA });
    expect(forged.error?.code).toBe(-32602);
    // From the start of B's own stream: only B's order.
    const fromStartB = await encodeEventCursor(B.orgId, 0);
    const own = await b.rpc<{ events: { data: { total: number } }[] }>("events/poll", { name: "order.created", arguments: {}, cursor: fromStartB });
    expect(own.result!.events.map((event) => event.data.total)).toEqual([250.5]);

    // The fallback tool: each company sees its own events, and nobody sees the other test company's planted one.
    const listA = await a.tool("list_recent_events", {});
    const listB = await b.tool("list_recent_events", {});
    expect((listA.structuredContent!.events as { data: { total: number } }[]).map((event) => event.data.total)).toEqual([300]);
    expect((listB.structuredContent!.events as { data: { total: number } }[]).map((event) => event.data.total)).toEqual([250.5]);
    for (const text of [JSON.stringify(own), JSON.stringify(listA), JSON.stringify(listB)]) {
      expect(text).not.toContain(OTHER_EVENT_CUSTOMER);
      expect(text).not.toContain(OTHER_EVENT_ORDER);
    }
    expect(JSON.stringify(listA)).not.toContain("250.5");
    expect(JSON.stringify(listB)).not.toContain('"total":300');
  });

  it("list_recent_events shows the newest first, with the next step for each, and the planted event only to its own company", async () => {
    const c = await newCompany();
    const me = connect(c, c.admin, "member");
    expect((await me.tool("list_recent_events", {})).content[0]!.text).toContain("No events yet");
    await me.order([{ product: "Widget", quantity: 1 }]);
    await me.order([{ product: "Gadget", quantity: 2 }]);
    const list = await me.tool("list_recent_events", { name: "order.created", limit: 5 });
    const events = list.structuredContent!.events as { name: string; data: { order_no: string }; next_step: string; published: boolean }[];
    expect(events.map((event) => event.data.order_no)).toEqual(["SO-1001", "SO-1000"]);
    expect(events[0]!.next_step).toContain("list_orders");
    expect(events[0]!.published).toBe(true);
    // The text alone says it all, for clients that show the model only the text: time zone, queue state, next step.
    const text = list.content[0]!.text;
    expect(text).toContain("SO-1001");
    expect(text).toContain(" UTC order.created: SO-1001");
    expect(text).toContain("handed to the delivery queue");
    expect(text).toContain("After order.created: Call list_orders");

    // The other test company (test/global-setup.ts) sees its own planted event.
    const other = createMcpHandler(() => createServer(env.DB, SHARED_URL, contextFor({ userId: "other-co-person", orgId: "test-other-company", role: "member" }), testServices()), {
      route: "/mcp",
    });
    const response = await other.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_recent_events", arguments: {} } }),
      }),
    );
    expect(await response.text()).toContain(OTHER_EVENT_ORDER);
  });
});

// ---------- the company object's claim ----------

describe("CompanyEvents: a claim cannot be won twice", () => {
  it("lets one sender claim an event for a subscription, and ignores it once delivered", async () => {
    const stub = companyEventsFor(env.COMPANY_EVENTS, { orgId: `evt-claims-${crypto.randomUUID().slice(0, 8)}` });
    const eventId = crypto.randomUUID();
    expect(await stub.claim("sub-1", eventId)).toBe("claimed");
    expect(await stub.claim("sub-1", eventId)).toBe("in_flight"); // a parallel copy of the same message
    await stub.release("sub-1", eventId); // the send failed: free to try again
    expect(await stub.claim("sub-1", eventId)).toBe("claimed");
    await stub.finish("sub-1", eventId, "delivered");
    expect(await stub.claim("sub-1", eventId)).toBe("delivered");
    expect(await stub.claim("sub-2", eventId)).toBe("claimed"); // another subscriber gets its own copy
  });
});
