import { testEmbedder } from "../src/embeddings";
import { env } from "cloudflare:workers";
// A tenant context for tests that call createServer directly. In production
// src/index.ts builds it with resolveTenant after verifying the token; here the test
// plays that part. Shared tier unless a test says otherwise.
import type { Role } from "../src/identity";
import type { ImportMessage } from "../src/imports/message";
import type { ReportParams } from "../src/reports/report";
import type { TenantContext } from "../src/tenancy/context";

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

// What src/index.ts passes to createServer: the settings cache (the test KV from
// wrangler.jsonc, fresh for each test file), the address for invitation links, a
// recording queue for the imports and a recording Workflow for the sales reports.
export function testServices(importQueue: Queue<ImportMessage> = recordingQueue().queue, salesReports: Workflow<ReportParams> = recordingWorkflow().workflow) {
  return { cache: env.CACHE, baseUrl: "http://localhost:8787", embedder: testEmbedder, userStates: env.USER_STATE, importQueue, salesReports };
}
