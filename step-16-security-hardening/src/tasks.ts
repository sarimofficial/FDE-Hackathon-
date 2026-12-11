// The MCP Tasks extension (step 14, io.modelcontextprotocol/tasks) on top of the step 13 Workflow.
//
// A TASK is how a client follows work that outlives one request. generate_sales_report (src/server.ts)
// starts the sales-report Workflow and, to a client that says it supports tasks, answers with a task
// handle at once instead of a result. The client then asks tasks/get (a few seconds apart) until the
// task has finished, answers the task's question with tasks/update, and may stop it with tasks/cancel.
//
// What a task IS here: the report. The task ID is the report ID, which is also the Workflow instance's
// ID, so any copy of this stateless Worker can answer for any task, and nothing is kept in memory. The
// status comes from the report's row in Neon (the business truth, under row-level security), mapped as
// taskView() below says. The Workflow engine is only touched to deliver an answer (sendEvent) and to
// stop a run (terminate).
//
// Who may do what (the tenant rules of step 7, again):
// - Every method first checks the task is in the CALLER'S company: the row is read through forTenant,
//   so another company's task ID is "no such task", with the same words as an ID that never existed.
// - tasks/update (the answer) must come from the person who started the task. The Workflow checks it
//   again, together with that person's CURRENT membership, right before it goes on (src/reports/workflow.ts).
// - tasks/cancel is for the person who started the task or a company admin.
//
// What the SDK does and does not do for us: it carries the per-request capability envelope, stamps
// resultType, and lets a server answer a method it has no built-in handler for (as for skills/list).
// It has no server-side Tasks API for this protocol revision, so the three methods are written here
// against the extension's specification.
import { errorKind } from "./safe-log";
import { DATA_NOTICE } from "./untrusted";
import { MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import { CONFIRMATION_EVENT, type ConfirmationEvent, periodOf, type ReportStatus, REPORT_TERMINAL, summarizeReport } from "./reports/report";
import { cancelReport, findReport, type ReportRow, viewOf } from "./reports/store";
import { envelopeFor } from "./tenancy/names";
import type { TenantContext } from "./tenancy/context";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
// The key of the one question a large report asks. Keys must never be reused within one task.
export const CONFIRM_KEY = "confirm_large_report";
// How often a client should ask again, in milliseconds.
export const POLL_INTERVAL_MS = 3000;

// ---------- does this client support tasks? ----------

// The capability a client declares on EVERY request (the 2026-07-28 per-request envelope): the
// reserved _meta key "io.modelcontextprotocol/clientCapabilities". The SDK lifts it out of _meta into
// ctx.mcpReq.envelope, so it is read from there, and from _meta as a fallback.
export function clientSupportsTasks(ctx: { mcpReq?: { envelope?: unknown; _meta?: unknown } } | undefined): boolean {
  const key = "io.modelcontextprotocol/clientCapabilities";
  // The SDK lifts the reserved keys out of _meta into ctx.mcpReq.envelope, keeping their full names.
  for (const holder of [ctx?.mcpReq?.envelope, ctx?.mcpReq?._meta]) {
    const declared = (holder as Record<string, { extensions?: Record<string, unknown> } | undefined> | undefined)?.[key]?.extensions;
    if (declared && TASKS_EXTENSION_ID in declared) return true;
  }
  return false;
}

// A task method called by a client that did not declare the extension is refused with -32021, which
// says what it would have to declare.
function requireTasks(ctx: ServerContext): void {
  if (!clientSupportsTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } });
  }
}

// ---------- a report row as a task ----------

type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

// The fields every task has (the specification's Task).
export interface TaskFields {
  taskId: string;
  status: TaskStatus;
  statusMessage: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
}

export type TaskView =
  | (TaskFields & { status: "working" | "cancelled" })
  | (TaskFields & { status: "input_required"; inputRequests: Record<string, unknown> })
  | (TaskFields & { status: "completed"; result: { content: { type: "text"; text: string }[]; structuredContent: unknown; isError: boolean } })
  | (TaskFields & { status: "failed"; error: { code: number; message: string } });

// What the person is asked before a large report runs: the size, in words, and one yes/no.
function confirmationRequest(row: ReportRow): Record<string, unknown> {
  const period = periodOf(row);
  const orders = row.orders_total === null ? "an unknown number of" : String(row.orders_total);
  return {
    [CONFIRM_KEY]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message:
          `This report covers ${row.years} years (${period}) and would read ${orders} orders, in pages of 250. ` +
          "Do you want to run it? Nothing has been read yet.",
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Run this report", description: "Yes to run the report, no to cancel it." } },
          required: ["confirm"],
        },
      },
    },
  };
}

// The words for a task that is working: where the run is, from what the run wrote on the row.
export function progressText(row: ReportRow): string {
  if (row.status === "queued") return "Waiting for the report run to start.";
  const total = row.orders_total === null ? "" : ` of ${row.orders_total} orders`;
  if (row.pages_read > 0) return `Reading orders: ${row.orders_read}${total} read (page ${row.pages_read}).`;
  return `Working: ${row.stage}${row.orders_total === null ? "" : ` (${row.orders_total} orders to read)`}.`;
}

// Maps a report to the task the client sees. Pure, so every status can be tested without a database.
//
//   queued, running          working, with the progress in words
//   awaiting_confirmation    input_required, with the question (answer it with tasks/update)
//   awaiting_approval and    completed: the report was made and saved. The result is the report as it is
//   published                NOW (a draft, or published once an admin approved it): the task is the
//                            making of the report, and publishing stays a separate decision (approve_report)
//   refused, expired         completed with isError: the report ran but is not published (or the person never
//                            answered), and the reason says why
//   cancelled                cancelled, with the reason
//   failed                   failed, with the reason as the error
export function taskView(row: ReportRow, now: Date = new Date()): TaskView {
  const base = {
    taskId: row.report_id,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: (row.finished_at ?? now).toISOString(),
    ttlMs: null, // the report row is kept, so the task can be read for as long as the report exists
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  const view = viewOf(row);
  const status: ReportStatus = row.status;
  switch (status) {
    case "queued":
    case "running":
      return { ...base, status: "working", statusMessage: progressText(row) };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for the person to confirm a large report.",
        inputRequests: confirmationRequest(row),
      };
    case "awaiting_approval":
    case "published": {
      const text =
        status === "published"
          ? `Report ${row.report_id} is published. ${summarizeReport(view.report!)}`
          : `Report ${row.report_id} is ready as a DRAFT and is NOT published. ${summarizeReport(view.report!)} ` +
            "A company admin must approve it with approve_report before it is published.";
      return {
        ...base,
        status: "completed",
        statusMessage: status === "published" ? "The report is published." : "The report is ready and waits for an admin's approval.",
        // Step 16: the report quotes product and customer names, so the finished result carries the same
        // untrusted-data notice as the tool's own answer (src/untrusted.ts); tasks/get builds it here, not the tool.
        result: { content: [{ type: "text", text }, { type: "text", text: DATA_NOTICE }], structuredContent: view, isError: false },
      };
    }
    case "refused":
    case "expired": {
      const reason = row.stopped_reason ?? "The report was not published.";
      return {
        ...base,
        status: "completed",
        statusMessage: reason,
        result: { content: [{ type: "text", text: `Report ${row.report_id} was not published. ${reason}` }], structuredContent: view, isError: true },
      };
    }
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.stopped_reason ?? "The task was cancelled." };
    case "failed":
      return {
        ...base,
        status: "failed",
        statusMessage: row.stopped_reason ?? "The report could not be completed.",
        error: { code: ProtocolErrorCode.InternalError, message: row.stopped_reason ?? "The report could not be completed." },
      };
  }
}

// What starting a task answers (the specification's CreateTaskResult): the handle, with resultType
// "task". The row exists before this is built, so tasks/get can already answer for it.
export function createTaskResult(row: ReportRow, now: Date = new Date()) {
  const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = taskView(row, now);
  return {
    resultType: "task" as const,
    taskId,
    status,
    statusMessage,
    createdAt,
    lastUpdatedAt,
    ttlMs,
    pollIntervalMs,
    // The tool result the TaskStatus widget reads (and what a client that ignores tasks shows).
    structuredContent: { report_id: taskId, year: row.year, years: row.years, status: row.status },
    // A client that reads this as an ordinary tool result still gets words it can show.
    content: [
      {
        type: "text" as const,
        text: `Task ${taskId} started: ${statusMessage} Follow it with tasks/get.`,
      },
    ],
  };
}

// ---------- the three methods ----------

const TaskParams = z.object({ taskId: z.uuid() });
const UpdateParams = TaskParams.extend({ inputResponses: z.record(z.string(), z.unknown()).optional() });
// What an elicitation answer looks like on the wire: accept (with the form's content), decline or cancel.
const ElicitationAnswer = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.record(z.string(), z.unknown()).optional() });

export interface TaskDeps {
  caller: TenantContext;
  read: <T>(work: (pg: Client) => Promise<T>) => Promise<T>;
  write: <T>(work: (pg: Client) => Promise<T>) => Promise<T>;
  salesReports: Workflow<import("./reports/report").ReportParams>;
}

// The same words for an ID that does not exist and an ID that belongs to another company.
const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);
const noSuchTask = () => invalid("No such task.");

export function registerTaskMethods(mcp: McpServer, deps: TaskDeps): void {
  const { caller, read, write, salesReports } = deps;
  const server = mcp.server;

  // The one place a task is found: in the CALLER'S company (row-level security), by its ID.
  async function taskRow(taskId: string): Promise<ReportRow> {
    let row: ReportRow | null;
    try {
      row = await read((pg) => findReport(pg, caller.orgId, caller.userId, taskId));
    } catch (error) {
      const pgError = error as { code?: unknown };
      console.error(`tasks: database error ${typeof pgError?.code === "string" ? pgError.code : "unknown"}`);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not answer just now. Try again in a moment.");
    }
    if (!row) throw noSuchTask();
    return row;
  }

  // The SDK types known method names against its own (older) task shapes, so these are registered by
  // name with our own schemas; the result is the specification's DetailedTask or an empty answer.
  const register = server.setRequestHandler.bind(server) as unknown as (
    method: string,
    schemas: { params: z.ZodType },
    handler: (params: unknown, ctx: ServerContext) => Promise<unknown>,
  ) => void;

  register("tasks/get", { params: TaskParams }, async (params, ctx) => {
    requireTasks(ctx);
    const { taskId } = TaskParams.parse(params);
    return taskView(await taskRow(taskId));
  });

  register("tasks/update", { params: UpdateParams }, async (params, ctx) => {
    requireTasks(ctx);
    const { taskId } = UpdateParams.parse(params);
    // The SDK lifts params.inputResponses off the request (it is the retry channel of the 2026 protocol) and
    // hands the well-formed entries over at ctx.mcpReq.inputResponses.
    const inputResponses = (ctx.mcpReq as { inputResponses?: Record<string, unknown> }).inputResponses;
    const row = await taskRow(taskId);
    // Only the person who started the task answers its question. (The run checks this again.)
    if (row.created_by !== caller.userId) throw invalid("Only the person who started this task can answer its question.");
    // Not waiting for an answer, or no answer to the question we asked: acknowledged, nothing happens
    // (an answer that arrives twice, or late, is harmless).
    if (row.status !== "awaiting_confirmation") return {};
    const answer = ElicitationAnswer.safeParse(inputResponses?.[CONFIRM_KEY]);
    if (!answer.success) return {};
    const accepted = answer.data.action === "accept" && answer.data.content?.confirm === true;
    const event: { type: string; payload: ConfirmationEvent } = {
      type: CONFIRMATION_EVENT,
      // The answerer is the verified caller (the tenant envelope), never a name inside the request.
      payload: { responder: envelopeFor(caller), accepted },
    };
    try {
      await (await salesReports.get(row.report_id)).sendEvent(event);
    } catch (error) {
      console.error(`tasks/update: could not deliver the answer for task ${row.report_id}: ${errorKind(error)}`);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered to the task's run. Nothing changed; try again.");
    }
    return {};
  });

  register("tasks/cancel", { params: TaskParams }, async (params, ctx) => {
    requireTasks(ctx);
    const { taskId } = TaskParams.parse(params);
    const row = await taskRow(taskId);
    if (row.created_by !== caller.userId && caller.role !== "admin") {
      throw invalid("Only the person who started this task, or a company admin, can cancel it.");
    }
    // Cooperative, as the specification allows: a task that has already finished (its report is saved, or
    // the run has ended) is left as it is, and the answer is still an acknowledgement.
    if (REPORT_TERMINAL.includes(row.status) || row.status === "awaiting_approval") return {};
    const reason = row.created_by === caller.userId ? "The person who started the report cancelled the task." : "A company admin cancelled the task.";
    // The row first (so the run, if it wakes, finds it cancelled), then the run itself is stopped.
    const cancelled = await write((pg) => cancelReport(pg, caller.orgId, row.report_id, reason));
    if (cancelled) {
      try {
        await (await salesReports.get(row.report_id)).terminate();
      } catch (error) {
        // The run may have ended meanwhile, or never started: the row already says cancelled.
        console.error(`tasks/cancel: could not terminate the run of task ${row.report_id}: ${errorKind(error)}`);
      }
    }
    return {};
  });

  // The extension is advertised to every caller; a task is only ever returned to a client that declares
  // it on the request (see clientSupportsTasks).
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
}
