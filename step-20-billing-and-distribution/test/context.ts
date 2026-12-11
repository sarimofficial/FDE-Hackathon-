import { testEmbedder } from "../src/embeddings";
import { env } from "cloudflare:workers";
// A tenant context for tests that call createServer directly. In production
// src/index.ts builds it with resolveTenant after verifying the token; here the test
// plays that part. Shared tier unless a test says otherwise.
import type { Role } from "../src/identity";
import type { ImportMessage } from "../src/imports/message";
import type { EventMessage } from "../src/events/publish";
import type { WebhookDeps } from "../src/events/webhook";
import type { ReportParams } from "../src/reports/report";
import type { TenantContext } from "../src/tenancy/context";
import type { BillingServices } from "../src/billing/meter";
import type { CompanyPlan } from "../src/billing/plans";

export function contextFor(person: { userId: string; orgId: string; role: Role }, extra: Partial<TenantContext> = {}): TenantContext {
  return { tier: "shared", databaseBinding: null, requestId: crypto.randomUUID(), ...person, ...extra };
}

// A stand-in for the order-imports queue (step 12). It keeps what bulk_import_orders sends, so a
// test can read the messages and hand them to the consumer itself, in the order and the number of
// times it chooses (a real queue would deliver them on its own schedule). Give it an error to
// make every send fail, as an unreachable queue would.
export function recordingQueue(failWith?: Error) {
  const sent: ImportMessage[] = [];
  const queue = {
    async send(body: ImportMessage) {
      if (failWith) throw failWith;
      sent.push(body);
    },
    async sendBatch(messages: Iterable<{ body: ImportMessage }>) {
      if (failWith) throw failWith;
      for (const message of messages) sent.push(message.body);
    },
  } as unknown as Queue<ImportMessage>;
  return { queue, sent };
}

// A stand-in for the sales-report Workflow binding (steps 13 and 14). The tools create a run and look runs up
// through it, so a test can read what they sent (the instance ID and the tenant envelope in the params,
// the approval events) and choose what the engine "says" a run is doing. The run's own steps are tested
// separately (test/reports.test.ts runs them with a step runner of its own). Give it an error to make
// starting a run fail, as an unreachable engine would, or `missing` to make every lookup fail.
export function recordingWorkflow({ failWith, missing = false }: { failWith?: Error; missing?: boolean } = {}) {
  const created: { id: string; params: ReportParams }[] = [];
  const events: { id: string; type: string; payload: unknown }[] = [];
  // The runs a tool or a task method terminated (tasks/cancel stops the run of the task it cancels).
  const terminated: string[] = [];
  const engineStatus = new Map<string, string>(); // instance id -> what status() says (default "running")
  // Every instance ID the tools asked the engine about. A report ID of another company must never get
  // here: the tools check the report in Neon, under row-level security, before they touch the engine.
  const looked: string[] = [];
  const workflow = {
    async create(options: { id: string; params: ReportParams }) {
      if (failWith) throw failWith;
      created.push(options);
      return { id: options.id };
    },
    async get(id: string) {
      looked.push(id);
      if (missing) throw new Error("instance.not_found");
      return {
        id,
        async status() {
          return { status: engineStatus.get(id) ?? "running" };
        },
        async sendEvent(event: { type: string; payload: unknown }) {
          events.push({ id, ...event });
        },
        async terminate() {
          terminated.push(id);
        },
      };
    },
  } as unknown as Workflow<ReportParams>;
  return { workflow, created, events, terminated, engineStatus, looked };
}

// A stand-in for the events queue (step 15): keeps the messages create_order publishes, so a test can hand
// them to the consumer itself, once or twice. Give it an error to make every send fail.
export function recordingEventsQueue(failWith?: Error) {
  const sent: EventMessage[] = [];
  const queue = {
    async send(body: EventMessage) {
      if (failWith) throw failWith;
      sent.push(body);
    },
    async sendBatch(messages: Iterable<{ body: EventMessage }>) {
      if (failWith) throw failWith;
      for (const message of messages) sent.push(message.body);
    },
  } as unknown as Queue<EventMessage>;
  return { queue, sent };
}

// A stand-in for the internet, for webhooks (step 15): host names resolve to the addresses given (default: a
// public documentation-free address), and every POST is recorded and answered by `answer` (default 200, and
// the verification challenge echoed back). No test ever reaches a real network.
export type Posted = { url: string; headers: Record<string, string>; body: string; redirect: RequestInit["redirect"] };
export function fakeInternet(options: { addresses?: Record<string, string[]>; answer?: (posted: Posted) => Response | Promise<Response> } = {}) {
  const posted: Posted[] = [];
  const webhook: WebhookDeps = {
    async resolve(host) {
      return options.addresses?.[host] ?? ["93.184.215.14"];
    },
    async fetch(input, init) {
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const entry: Posted = { url: input, headers, body: String(init.body), redirect: init.redirect };
      posted.push(entry);
      if (options.answer) return options.answer(entry);
      const parsed = JSON.parse(entry.body) as { type?: string; challenge?: string };
      return parsed.type === "verification" ? Response.json({ challenge: parsed.challenge }) : new Response(null, { status: 204 });
    },
  };
  return { webhook, posted };
}

// Step 16: destructive tools ask the person to type a word first (src/confirm.ts). Tests that are about what the
// tool DOES, not about the confirmation, call it through this: the first call is asked, and the second carries
// the token and the word, as a client without elicitation does once the person has typed it. A first call that
// is not a confirmation question (an error, a refusal, nothing to confirm) is returned as it is.
type MaybeConfirm = { isError?: boolean; structuredContent?: Record<string, unknown> };
export async function confirmedCall<T extends MaybeConfirm>(call: (args: Record<string, unknown>) => Promise<T>, args: Record<string, unknown>): Promise<T> {
  const first = await call(args);
  const asked = first.structuredContent;
  if (!first.isError || asked?.confirmation !== "needed") return first;
  return call({ ...args, confirmation_token: asked.confirmation_token, confirm: asked.confirm_word });
}

// What src/index.ts passes to createServer: the settings cache (the test KV from
// wrangler.jsonc, fresh for each test file), the address for invitation links, a
// recording queue for the imports, a recording Workflow for the sales reports, and (step 15)
// a recording events queue, the test CompanyEvents objects and a fake internet for webhooks.
export function testServices(
  importQueue: Queue<ImportMessage> = recordingQueue().queue,
  salesReports: Workflow<ReportParams> = recordingWorkflow().workflow,
  events: { eventsQueue?: Queue<EventMessage>; webhook?: WebhookDeps } = {},
) {
  return {
    cache: env.CACHE,
    baseUrl: "http://localhost:8787",
    embedder: testEmbedder,
    userStates: env.USER_STATE,
    importQueue,
    salesReports,
    eventsQueue: events.eventsQueue ?? recordingEventsQueue().queue,
    companyEvents: env.COMPANY_EVENTS,
    webhook: events.webhook ?? fakeInternet().webhook,
    // Step 16: the test confirmation key (vitest.config.ts) and a made-up client app for the audit log.
    confirmationKey: env.CONFIRMATION_KEY,
    clientId: "test-client",
    billing: testBilling(),
  };
}

// Step 20: the plan check for tests that are not about billing. Every company is on the Team plan here, so its limit
// never gets in their way, and the usage objects are the test ones (fresh for each test file). test/billing.test.ts
// passes its own: plans read from the test database, and a clock it controls.
export function testBilling(overrides: Partial<BillingServices> = {}): BillingServices {
  const team: CompanyPlan = { plan: "team", status: "active" };
  return { usage: env.COMPANY_USAGE, upgradeLinks: true, planFor: async () => team, ...overrides };
}
