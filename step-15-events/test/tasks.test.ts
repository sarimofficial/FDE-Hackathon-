// Step 14: the sales report as an MCP task (src/tasks.ts), through the real MCP handler.
//
// The Workflow's own steps are tested in test/reports.test.ts (including the large-report question, the
// removal of the person while the run waits for their answer, and cancellation). Here the three task
// methods and the tool that starts a task are tested as a client sees them:
//  - the capability: a task is only handed to a client that declares the extension on the request, and the
//    three methods refuse a client that did not (-32021);
//  - every status of a report as the task it maps to;
//  - tenant isolation: another company's task ID is "no such task" for get, update and cancel, with the same
//    words as an ID that never existed, and the other company's report is never touched;
//  - who may answer (the person who started it) and who may cancel (that person or an admin), and that
//    cancelling stops the run in the engine;
//  - the step 13 tools still work as the fallback.
// The engine is a recording stand-in (test/context.ts recordingWorkflow), so the tests can read exactly what the
// methods sent to it.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import type { Role } from "../src/identity";
import { buildReport, CONFIRMATION_EVENT, type ReportStatus, type Tally } from "../src/reports/report";
import { reserveReport } from "../src/reports/store";
import { createServer } from "../src/server";
import { CONFIRM_KEY, createTaskResult, TASKS_EXTENSION_ID, taskView } from "../src/tasks";
import type { TenantContext as Caller } from "../src/tenancy/context";
import { forTenant } from "../src/tenant";
import { contextFor, recordingWorkflow, testServices } from "./context";

vi.setConfig({ testTimeout: 180_000 });

const SHARED_URL = inject("testDatabaseUrl");
const SHARED_OWNER_URL = inject("testOwnerUrl");
const NOW = () => new Date().toISOString();

// ---------- companies and people (test D1) ----------

async function addCompany(name: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)').bind(id, name, `test-${id}`, NOW()).run();
  return id;
}
async function addPerson(name: string, orgId: string, role: Role): Promise<Caller> {
  const userId = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
    .bind(userId, name, `${userId}@example.com`, NOW(), NOW())
    .run();
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, NOW())
    .run();
  return contextFor({ userId, orgId, role });
}

// Two members and an admin of one company, and a member of ANOTHER company.
async function world() {
  const orgId = await addCompany("Tasks Co");
  const otherOrgId = await addCompany("Other Tasks Co");
  return {
    orgId,
    otherOrgId,
    starter: await addPerson("Starter", orgId, "member"),
    colleague: await addPerson("Colleague", orgId, "member"),
    admin: await addPerson("Admin", orgId, "admin"),
    outsider: await addPerson("Outsider", otherOrgId, "admin"),
  };
}

// ---------- reports in Neon, in each status ----------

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

const TALLIES: Tally[] = [
  { kind: "month", key: "2026-03", name: "2026-03", orders: 2, units: 4, revenue: 700 },
  { kind: "product", key: "1", name: "Widget", orders: 2, units: 4, revenue: 700 },
  { kind: "customer", key: "1", name: "Buyer One", orders: 2, units: 4, revenue: 700 },
];

// The row start_sales_report / generate_sales_report records, moved to the status a test wants, with the
// other columns that status needs (the table's CHECK constraints require them).
async function reportIn(who: Caller, status: ReportStatus, years = 1): Promise<string> {
  const reportId = crypto.randomUUID();
  const reserved = await forTenant(SHARED_URL, { orgId: who.orgId }, (pg) => reserveReport(pg, who.orgId, reportId, who.userId, 2026, years), { readOnly: false });
  expect(reserved).toBe(true);
  const report = JSON.stringify(buildReport(2026, years, "2026-12-10", TALLIES));
  const set: Record<string, [string, unknown[]]> = {
    queued: ["status = 'queued'", []],
    running: ["status = 'running', stage = 'reading orders: page 1 of 3', pages_read = 1, orders_read = 250, orders_total = 700", []],
    awaiting_confirmation: ["status = 'awaiting_confirmation', stage = 'waiting for the person to confirm the size', orders_total = 620", []],
    awaiting_approval: ["status = 'awaiting_approval', stage = 'waiting for an admin', report = $3::jsonb", [report]],
    published: ["status = 'published', stage = 'published', report = $3::jsonb, approved_by = 'someone', published_at = now(), finished_at = now()", [report]],
    refused: ["status = 'refused', stage = 'refused', stopped_reason = 'The approver is no longer an admin.', finished_at = now()", []],
    expired: ["status = 'expired', stage = 'expired', stopped_reason = 'Nobody answered in time.', finished_at = now()", []],
    cancelled: ["status = 'cancelled', stage = 'cancelled', stopped_reason = 'The person cancelled.', finished_at = now()", []],
    failed: ["status = 'failed', stage = 'failed', stopped_reason = 'A step kept failing.', finished_at = now()", []],
  };
  const [assignments, extra] = set[status]!;
  await owner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [who.orgId]);
    await db.query(`UPDATE public.sales_reports SET ${assignments} WHERE org_id = $1 AND report_id = $2`, [who.orgId, reportId, ...extra]);
    await db.query("COMMIT");
  });
  return reportId;
}

const rowOf = (orgId: string, reportId: string) =>
  owner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const row = (await db.query("SELECT status, stopped_reason FROM public.sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0] as
      | { status: string; stopped_reason: string | null }
      | undefined;
    await db.query("COMMIT");
    return row;
  });

// ---------- calling the server as one caller, with or without the extension ----------

type Reply<T> = { id: number; result?: T; error?: { code: number; message: string; data?: unknown } };
type Mode = "tasks" | "none" | "legacy-meta";

// The per-request envelope of protocol revision 2026-07-28 declares what the client supports; "none"
// declares nothing, and "legacy-meta" puts only the capability key in _meta (no protocol version).
function metaFor(mode: Mode) {
  const capabilities = mode === "tasks" || mode === "legacy-meta" ? { extensions: { [TASKS_EXTENSION_ID]: {} } } : {};
  if (mode === "legacy-meta") return { "io.modelcontextprotocol/clientCapabilities": capabilities };
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "tasks-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
}

function as(caller: Caller, mode: Mode = "tasks", engine = recordingWorkflow()) {
  const handler = createMcpHandler(() => createServer(env.DB, SHARED_URL, caller, testServices(undefined, engine.workflow)), { route: "/mcp" });
  async function rpc<T>(method: string, params: Record<string, unknown>, id = 1): Promise<Reply<T>> {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-method": method,
          ...(method === "tools/call" ? { "mcp-name": String(params.name) } : {}),
          ...(method.startsWith("tasks/") ? { "mcp-name": String(params.taskId) } : {}),
          ...(mode === "legacy-meta" ? {} : { "mcp-protocol-version": "2026-07-28" }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: metaFor(mode) } }),
      }),
    );
    const body = await response.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json) as Reply<T>;
  }
  return { rpc, engine };
}

type Task = {
  resultType?: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  ttlMs?: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: { required: string[] } } }>;
  result?: { content: { text: string }[]; isError: boolean; structuredContent: { status: string } };
  error?: { code: number; message: string };
};

const confirmYes = { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } };

describe("the capability: tasks only for a client that declares the extension", () => {
  it("advertises the extension, and starts a task for a client that declares it", async () => {
    const w = await world();
    const { rpc, engine } = as(w.starter, "tasks");
    const reply = await rpc<Task & { content: { text: string }[] }>("tools/call", { name: "generate_sales_report", arguments: { year: 2026 } });
    expect(reply.error).toBeUndefined();
    const task = reply.result!;
    // The handle (the specification's CreateTaskResult): resultType "task", the task ID, a status and a poll interval.
    expect(task.resultType).toBe("task");
    expect(task.taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(task.status).toBe("working");
    expect(task.pollIntervalMs).toBeGreaterThan(0);
    // The task ID is the report ID and the Workflow instance's ID, and the run carries the tenant envelope.
    expect(engine.created).toHaveLength(1);
    expect(engine.created[0]!.id).toBe(task.taskId);
    expect(engine.created[0]!.params).toMatchObject({ report_id: task.taskId, year: 2026, years: 1, envelope: { orgId: w.orgId, userId: w.starter.userId } });
    expect((await rowOf(w.orgId, task.taskId))?.status).toBe("queued");
  });

  it("also recognises the capability when only the _meta key is present", async () => {
    const w = await world();
    const { rpc } = as(w.starter, "legacy-meta");
    const reply = await rpc<Task>("tools/call", { name: "generate_sales_report", arguments: {} });
    expect(reply.result?.resultType).toBe("task");
  });

  it("gives a client WITHOUT the extension the step 13 behaviour: a report ID and the fallback tools", async () => {
    const w = await world();
    const { rpc, engine } = as(w.starter, "none");
    const reply = await rpc<{ resultType?: string; content: { text: string }[]; structuredContent: { report_id: string; status: string } }>("tools/call", {
      name: "generate_sales_report",
      arguments: { year: 2026 },
    });
    expect(reply.result?.resultType).not.toBe("task");
    expect(reply.result!.structuredContent.status).toBe("queued");
    expect(reply.result!.content[0]!.text).toContain("get_report_status");
    expect(engine.created).toHaveLength(1);
    // ... and get_report_status follows it, as in step 13.
    const status = await rpc<{ structuredContent: { report_id: string; status: string } }>("tools/call", {
      name: "get_report_status",
      arguments: { report_id: reply.result!.structuredContent.report_id },
    });
    expect(status.result!.structuredContent.status).toBe("queued");
  });

  it("refuses a report over more than one year for a client without tasks, and starts nothing", async () => {
    const w = await world();
    const { rpc, engine } = as(w.starter, "none");
    const reply = await rpc<{ isError: boolean; content: { text: string }[] }>("tools/call", { name: "generate_sales_report", arguments: { year: 2026, years: 2 } });
    expect(reply.result!.isError).toBe(true);
    expect(reply.result!.content[0]!.text).toContain("start_sales_report");
    expect(engine.created).toHaveLength(0);
  });

  it("starts a two-year report as a task, with the years in the run's params", async () => {
    const w = await world();
    const { rpc, engine } = as(w.starter, "tasks");
    const reply = await rpc<Task>("tools/call", { name: "generate_sales_report", arguments: { year: 2026, years: 2 } });
    expect(reply.result?.resultType).toBe("task");
    expect(engine.created[0]!.params).toMatchObject({ year: 2026, years: 2 });
  });

  it("refuses tasks/get, tasks/update and tasks/cancel from a client that did not declare the extension (-32021)", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "running");
    const { rpc } = as(w.starter, "none");
    for (const [method, params] of [
      ["tasks/get", { taskId }],
      ["tasks/update", { taskId, inputResponses: confirmYes }],
      ["tasks/cancel", { taskId }],
    ] as const) {
      const reply = await rpc(method, params);
      expect(reply.error?.code, method).toBe(-32021);
      expect(JSON.stringify(reply.error?.data)).toContain(TASKS_EXTENSION_ID);
    }
    expect((await rowOf(w.orgId, taskId))?.status).toBe("running");
  });
});

describe("tasks/get: each report status as a task", () => {
  async function get(status: ReportStatus, years = 1): Promise<Task> {
    const w = await world();
    const taskId = await reportIn(w.starter, status, years);
    const reply = await as(w.colleague).rpc<Task>("tasks/get", { taskId });
    expect(reply.error).toBeUndefined();
    expect(reply.result!.taskId).toBe(taskId);
    return reply.result!;
  }

  it("queued and running are working, with the progress in words", async () => {
    expect((await get("queued")).status).toBe("working");
    const running = await get("running");
    expect(running.status).toBe("working");
    expect(running.statusMessage).toContain("250");
    expect(running.statusMessage).toContain("700");
  });

  it("awaiting_confirmation is input_required, with the question, the size and a yes/no form", async () => {
    const task = await get("awaiting_confirmation", 2);
    expect(task.status).toBe("input_required");
    const request = task.inputRequests![CONFIRM_KEY]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain("620 orders");
    expect(request.params.message).toContain("2025 to 2026");
    expect(request.params.requestedSchema.required).toEqual(["confirm"]);
  });

  it("awaiting_approval is completed with the DRAFT as the result; published is completed with the report", async () => {
    const draft = await get("awaiting_approval");
    expect(draft.status).toBe("completed");
    expect(draft.result!.isError).toBe(false);
    expect(draft.result!.content[0]!.text).toContain("DRAFT");
    expect(draft.result!.structuredContent.status).toBe("awaiting_approval");
    const published = await get("published");
    expect(published.status).toBe("completed");
    expect(published.result!.content[0]!.text).toContain("is published");
  });

  it("refused and expired are completed with an error result that says why; cancelled and failed are their own statuses", async () => {
    for (const status of ["refused", "expired"] as const) {
      const task = await get(status);
      expect(task.status).toBe("completed");
      expect(task.result!.isError).toBe(true);
      expect(task.result!.content[0]!.text).toContain("not published");
    }
    const cancelled = await get("cancelled");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.statusMessage).toBe("The person cancelled.");
    const failed = await get("failed");
    expect(failed.status).toBe("failed");
    expect(failed.error).toEqual({ code: -32603, message: "A step kept failing." });
  });

  it("a colleague of the company sees the task (the task belongs to the company), the engine is not asked", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "running");
    const { rpc, engine } = as(w.colleague);
    expect((await rpc<Task>("tasks/get", { taskId })).result?.status).toBe("working");
    expect(engine.looked).toEqual([]);
  });
});

describe("tenant isolation: another company's task is no such task", () => {
  it("get, update and cancel from another company refuse alike, never touch the engine, and change nothing", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "awaiting_confirmation", 2);
    const never = crypto.randomUUID();
    const { rpc, engine } = as(w.outsider);
    for (const [method, params] of [
      ["tasks/get", { taskId }],
      ["tasks/update", { taskId, inputResponses: confirmYes }],
      ["tasks/cancel", { taskId }],
    ] as const) {
      const foreign = await rpc(method, params);
      const missing = await rpc(method, { ...params, taskId: never });
      expect(foreign.error?.code, method).toBe(-32602);
      // The same words for an ID that exists in another company and one that exists nowhere.
      expect(foreign.error?.message, method).toBe(missing.error?.message);
    }
    expect(engine.looked).toEqual([]);
    expect(engine.events).toEqual([]);
    const row = await rowOf(w.orgId, taskId);
    expect(row?.status).toBe("awaiting_confirmation");
  });

  it("generate_sales_report records the task in the CALLER's company only", async () => {
    const w = await world();
    const { rpc } = as(w.outsider);
    const task = (await rpc<Task>("tools/call", { name: "generate_sales_report", arguments: {} })).result!;
    expect(await rowOf(w.orgId, task.taskId)).toBeUndefined();
    expect((await rowOf(w.otherOrgId, task.taskId))?.status).toBe("queued");
  });
});

describe("tasks/update: the answer to a large report's question", () => {
  it("sends the person's yes to the run, naming them from the verified token", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "awaiting_confirmation", 2);
    const { rpc, engine } = as(w.starter);
    const reply = await rpc("tasks/update", { taskId, inputResponses: confirmYes });
    expect(reply.error).toBeUndefined();
    expect(engine.events).toHaveLength(1);
    expect(engine.events[0]).toMatchObject({
      id: taskId,
      type: CONFIRMATION_EVENT,
      payload: { responder: { orgId: w.orgId, userId: w.starter.userId }, accepted: true },
    });
  });

  it("a no, a decline and a cancel all send accepted: false", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "awaiting_confirmation", 2);
    const { rpc, engine } = as(w.starter);
    await rpc("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: false } } } });
    await rpc("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "decline" } } });
    await rpc("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "cancel" } } });
    expect(engine.events.map((event) => (event.payload as { accepted: boolean }).accepted)).toEqual([false, false, false]);
  });

  it("only the person who started the task may answer: a colleague, even an admin, is refused and nothing is sent", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "awaiting_confirmation", 2);
    for (const other of [w.colleague, w.admin]) {
      const { rpc, engine } = as(other);
      const reply = await rpc("tasks/update", { taskId, inputResponses: confirmYes });
      expect(reply.error?.code).toBe(-32602);
      expect(engine.events).toEqual([]);
    }
  });

  it("is acknowledged and does nothing when the task is not waiting, or the answer is for another question", async () => {
    const w = await world();
    const running = await reportIn(w.starter, "running");
    const waiting = await reportIn(w.starter, "awaiting_confirmation", 2);
    const { rpc, engine } = as(w.starter);
    expect((await rpc("tasks/update", { taskId: running, inputResponses: confirmYes })).error).toBeUndefined();
    expect((await rpc("tasks/update", { taskId: waiting, inputResponses: { some_other_key: { action: "accept", content: { confirm: true } } } })).error).toBeUndefined();
    expect((await rpc("tasks/update", { taskId: waiting, inputResponses: { [CONFIRM_KEY]: "yes please" } })).error).toBeUndefined();
    expect((await rpc("tasks/update", { taskId: waiting, inputResponses: {} })).error).toBeUndefined();
    expect(engine.events).toEqual([]);
  });

  it("says so when the answer cannot be delivered to the run, and changes nothing", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "awaiting_confirmation", 2);
    const { rpc } = as(w.starter, "tasks", recordingWorkflow({ missing: true }));
    const reply = await rpc("tasks/update", { taskId, inputResponses: confirmYes });
    expect(reply.error?.code).toBe(-32603);
    expect((await rowOf(w.orgId, taskId))?.status).toBe("awaiting_confirmation");
  });
});

describe("tasks/cancel: cancelling a task stops its Workflow run", () => {
  it("the person who started it cancels: the row is cancelled with a reason and the run is terminated", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "running");
    const { rpc, engine } = as(w.starter);
    expect((await rpc("tasks/cancel", { taskId })).error).toBeUndefined();
    const row = await rowOf(w.orgId, taskId);
    expect(row?.status).toBe("cancelled");
    expect(row?.stopped_reason).toContain("cancelled");
    expect(engine.terminated).toEqual([taskId]);
    // And tasks/get now says cancelled, with the reason.
    const task = (await rpc<Task>("tasks/get", { taskId })).result!;
    expect(task.status).toBe("cancelled");
  });

  it("works while the task waits for the person's answer, and an answer that arrives later changes nothing", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "awaiting_confirmation", 2);
    const { rpc, engine } = as(w.starter);
    await rpc("tasks/cancel", { taskId });
    expect((await rowOf(w.orgId, taskId))?.status).toBe("cancelled");
    expect(engine.terminated).toEqual([taskId]);
    await rpc("tasks/update", { taskId, inputResponses: confirmYes });
    expect(engine.events).toEqual([]);
  });

  it("a company admin may cancel a colleague's task; a plain colleague may not", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "running");
    const refused = as(w.colleague);
    expect((await refused.rpc("tasks/cancel", { taskId })).error?.code).toBe(-32602);
    expect(refused.engine.terminated).toEqual([]);
    expect((await rowOf(w.orgId, taskId))?.status).toBe("running");
    const allowed = as(w.admin);
    expect((await allowed.rpc("tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await rowOf(w.orgId, taskId))?.status).toBe("cancelled");
    expect(allowed.engine.terminated).toEqual([taskId]);
  });

  it("is an acknowledgement and changes nothing for a task that has already finished", async () => {
    const w = await world();
    const done = await reportIn(w.starter, "awaiting_approval");
    const published = await reportIn(w.starter, "published");
    const { rpc, engine } = as(w.starter);
    expect((await rpc("tasks/cancel", { taskId: done })).error).toBeUndefined();
    expect((await rpc("tasks/cancel", { taskId: published })).error).toBeUndefined();
    expect((await rowOf(w.orgId, done))?.status).toBe("awaiting_approval");
    expect((await rowOf(w.orgId, published))?.status).toBe("published");
    expect(engine.terminated).toEqual([]);
  });

  it("still marks the row cancelled when the engine can no longer find the run", async () => {
    const w = await world();
    const taskId = await reportIn(w.starter, "running");
    const { rpc } = as(w.starter, "tasks", recordingWorkflow({ missing: true }));
    expect((await rpc("tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await rowOf(w.orgId, taskId))?.status).toBe("cancelled");
  });
});

describe("the pure mapping", () => {
  const row = (status: ReportStatus) => ({
    report_id: crypto.randomUUID(),
    created_by: "u",
    year: 2026,
    years: 1,
    status,
    stage: "stage",
    pages_read: 0,
    orders_read: 0,
    orders_total: null,
    report: null,
    created_at: new Date("2026-12-10T10:00:00Z"),
    published_at: null,
    finished_at: null,
    stopped_reason: null,
  });

  it("a task handle carries the fields the specification names", () => {
    const handle = createTaskResult(row("queued"), new Date("2026-12-10T10:00:05Z"));
    expect(handle).toMatchObject({ resultType: "task", status: "working", createdAt: "2026-12-10T10:00:00.000Z", ttlMs: null });
    expect(handle.pollIntervalMs).toBeGreaterThan(0);
  });

  it("a running task with no pages read yet still says something useful", () => {
    expect(taskView(row("running")).statusMessage).toContain("stage");
    expect(taskView(row("queued")).statusMessage).toContain("start");
  });
});
