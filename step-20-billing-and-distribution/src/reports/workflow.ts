// The sales report as a Cloudflare Workflow (step 13), also the engine behind its MCP task (step 14).
//
// A Workflow is one job written as NAMED STEPS. The engine saves each step's result, so after a
// crash, a redeploy or a long wait the run replays the saved results and carries on with the first
// step that has not finished. A step that throws is retried (the retry settings below); a step that
// finished is never run again. The run is started by start_sales_report, and its ID is the report's
// ID, and (step 14) the ID of the MCP task that stands for the run. It ends in one of these outcomes:
// published, refused, expired, cancelled or failed.
//
// The steps, in order:
//   begin             lock the report row, check it is this company's and this person's, take a
//                     snapshot (the newest order of the period), and mark the report running, or, when the
//                     report covers MORE than one year (step 14), awaiting_confirmation
//   wait-for-confirmation / check-confirmation / resume-after-confirmation
//                     only for a large report: the run waits (step.waitForEvent) for the person who started
//                     it to answer the task's question (tasks/update), re-checks that the answer is from
//                     that person and that they are STILL a member of the company, and only then goes on
//   read-page-1..N    read the period's orders 250 at a time and total each page by month, product
//                     and customer (one step per page: a finished page is never read again)
//   build-report      merge the pages into the report (no database; the same input, the same report)
//   save-report       write the report into the row as a DRAFT, status awaiting_approval
//   wait-for-approval wait (step.waitForEvent) for approve_report's event, at most 3 days. While it
//                     waits the instance is hibernating: it uses no CPU and holds no connection
//   publish           re-check the approver and the starter in D1 NOW, then publish, or refuse
//   mark-expired / record-failure   the other two ways a run can end, so the row never stays "running"
//
// IDEMPOTENT: a step can run twice (a retry after a timeout whose result was lost, or an engine
// restart), so each one does the same thing the second time: reads are repeatable because every page
// is bounded by the snapshot, and every write is an UPDATE that names the states it may start from
// and sets the same values (src/reports/store.ts).
//
// Rules of Workflows that this file keeps: anything that is not the same on every replay (the date,
// the database, D1) is inside a step; step names are fixed words or a page number taken from earlier
// results; and each database step opens its OWN connection and finishes with it, never one shared
// between steps (Hyperdrive connections are not kept across steps).
//
// TENANT ENVELOPE and AUTHORITY: the params carry the step 7 envelope. The run reads the company and
// the person only from it, routes to the company's database with the same tenant router as every
// tool, and runs every query through forTenant, so row-level security limits it to that company. The
// person who approved must still be an admin of the company, and the person who started the report
// must still be a member, at the moment of publishing (not when the run began, and not when the
// approval was sent): a Workflow can wait for days, and people are removed and demoted meanwhile.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Client } from "pg";
import { todayInPakistan } from "../dates";
import { currentRole } from "../identity";
import { backgroundRefusal } from "../billing/store";
import { tierOf } from "../tenancy/context";
import { salesDatabaseFor } from "../tenancy/router";
import { forTenant } from "../tenant";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalEvent,
  buildReport,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  ConfirmationEvent,
  firstYearOf,
  periodOf,
  MAX_PAGES,
  mergeTallies,
  PAGE_ORDERS,
  PAGE_SQL,
  PAGE_TALLIES_SQL,
  type PageResult,
  REPORT_TERMINAL,
  ReportParams,
  type ReportStatus,
  SNAPSHOT_SQL,
  type Tally,
} from "./report";
import { BEGIN_RUN_SQL, CONFIRMED_SQL, LOCK_REPORT_SQL, PROGRESS_SQL, PUBLISH_SQL, SAVE_REPORT_SQL, STOP_SQL } from "./store";

export interface ReportDeps {
  db: D1Database; // Better Auth's tables: who is a member, with which role, and the tenant registry
  bindings: object; // the Worker's env: the Hyperdrive bindings the tenant router picks from
}

// A problem with the REPORT (not with the network): retrying cannot fix it, and its message is
// written for the person and the model, so it is stored on the report as the reason. The name is
// what survives the trip through the engine, so the check below uses the name, not `instanceof`.
export class ReportError extends NonRetryableError {
  constructor(message: string) {
    super(message, "ReportError");
  }
}

// The run does not belong to the report it names: no such report in the envelope's company, or a
// report that another person started. Nothing is recorded on the report in that case (it is not this
// run's report, so a run that is not what it claims to be must not be able to mark it failed).
export class WrongRunError extends NonRetryableError {
  constructor(message: string) {
    super(message, "WrongRunError");
  }
}

export const GENERIC_FAILURE =
  "The report could not be completed: a step kept failing, even after being retried. Nothing was published. Start a new report to try again.";
export const CONFIRMATION_EXPIRED_REASON = `The person who started the large report did not confirm it within ${CONFIRMATION_TIMEOUT}, so it was not made. Start a new report if it is still needed.`;
export const EXPIRED_REASON = `No admin approved the report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report if it is still needed.`;

// What a database step does when it fails: another try after 10, 20, 40 and 80 seconds (the "limit"
// is the number of RETRIES, so a step runs at most 5 times), and no attempt may run over a minute.
// Then the step fails for good and the run's catch block records the failure on the report.
const DB_STEP = { retries: { limit: 4, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep) {
    return runSalesReport(event, step, { db: this.env.DB, bindings: this.env });
  }
}

// ---------- one run ----------

// What the run returns when it ends without an error; the engine keeps it as the instance's output.
export interface RunResult {
  report_id: string;
  outcome: ReportStatus; // published, refused, expired or cancelled (failed ends the run as an error instead)
  reason?: string;
}

// The company's database, by the tenant router (it fails closed: a dedicated company whose binding
// is missing is never sent to the shared database), then ONE transaction as that company.
async function inCompany<T>(deps: ReportDeps, orgId: string, work: (pg: Client) => Promise<T>): Promise<T> {
  const route = salesDatabaseFor(deps.bindings, await tierOf(deps.db, orgId));
  if (!route.ok) throw new ReportError("The company's sales database is not available, so the report could not be made.");
  return forTenant(route.connectionString, { orgId }, work, { readOnly: false });
}

export const STARTER_GONE_REASON =
  "The person who started this report is no longer a member of the company, so the draft was not saved and the report was cancelled.";

export async function runSalesReport(event: WorkflowEvent<ReportParams>, step: WorkflowStep, deps: ReportDeps): Promise<RunResult> {
  // The params were stored by the engine and outlive the request that made them: check them again.
  // Without a valid envelope there is no company to record anything on, so the run just ends.
  const parsed = ReportParams.safeParse(event.payload);
  if (!parsed.success) throw new NonRetryableError("The run's parameters are not a valid sales report request.");
  const { envelope, report_id: reportId, year, years } = parsed.data;
  const { orgId, userId } = envelope;
  const firstYear = firstYearOf(year, years);

  try {
    // 1. begin
    const begin = await step.do("begin", DB_STEP, () =>
      inCompany(deps, orgId, async (pg) => {
        const row = (await pg.query<{ created_by: string; year: number; years: number; status: ReportStatus }>(LOCK_REPORT_SQL, [orgId, reportId])).rows[0];
        // Row-level security shows only this company's reports, so another company's ID is "no such report".
        if (!row) throw new WrongRunError("No such report in this company.");
        if (row.created_by !== userId || row.year !== year || row.years !== years) throw new WrongRunError("This report was not started by the person named in the run.");
        // Already finished (a replay after the end): nothing to do, and the row is left as it is.
        if (REPORT_TERMINAL.includes(row.status)) return { stop: row.status, max_order_id: 0, pages: 0, confirm: false };
        const snapshot = (await pg.query<{ max_order_id: number; orders: number }>(SNAPSHOT_SQL, [orgId, firstYear, year])).rows[0]!;
        const pages = Math.ceil(snapshot.orders / PAGE_ORDERS);
        if (pages > MAX_PAGES) {
          throw new ReportError(
            `${periodOf({ year, years })} has ${snapshot.orders} orders, more than the ${MAX_PAGES * PAGE_ORDERS} one report can read. Nothing was published.`,
          );
        }
        // More than one year of orders is a large report: wait for the person's confirmation first.
        const confirm = years > 1;
        await pg.query(BEGIN_RUN_SQL, [
          orgId,
          reportId,
          confirm ? "waiting for the person to confirm the size" : "starting",
          confirm ? "awaiting_confirmation" : "running",
          snapshot.orders,
        ]);
        return { stop: null, max_order_id: snapshot.max_order_id, pages, confirm };
      }),
    );
    if (begin.stop) return { report_id: reportId, outcome: begin.stop };

    // 1b. a large report waits here for the person's answer (the task is input_required). The instance
    // hibernates, like the approval wait below. An answer sent EARLIER than this point is kept and
    // delivered when the run gets here; a timeout makes waitForEvent throw, so it is caught.
    if (begin.confirm) {
      let answer: { payload: unknown } | null;
      try {
        answer = await step.waitForEvent<ConfirmationEvent>("wait-for-confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT });
      } catch {
        answer = null;
      }
      if (!answer) return await stop(step, deps, orgId, reportId, "expired", CONFIRMATION_EXPIRED_REASON);
      // AUTHORITY at run time: the answer is data from outside, and the person may have been removed
      // from the company while the run waited. D1 is read NOW, inside a step so a replay agrees.
      const answered = answer.payload;
      const check = await step.do("check-confirmation", DB_STEP, async () => ({
        refusal: await confirmationRefusal(deps.db, answered, orgId, userId),
      }));
      if (check.refusal) return await stop(step, deps, orgId, reportId, "cancelled", check.refusal);
      const resumed = await step.do("resume-after-confirmation", DB_STEP, () =>
        inCompany(deps, orgId, async (pg) => {
          const row = (await pg.query<{ status: ReportStatus }>(LOCK_REPORT_SQL, [orgId, reportId])).rows[0];
          if (!row) throw new WrongRunError("No such report in this company.");
          if (row.status === "running") return { stop: null }; // a retry after an attempt that already resumed it
          // Cancelled (tasks/cancel) while the answer was on its way: it stays cancelled.
          if (row.status !== "awaiting_confirmation") return { stop: row.status };
          await pg.query(CONFIRMED_SQL, [orgId, reportId]);
          return { stop: null };
        }),
      );
      if (resumed.stop) return { report_id: reportId, outcome: resumed.stop };
    }

    // 2. read-page-1 .. read-page-N: the page number comes from the earlier results, so a replay
    // names the same steps in the same order and the saved results are found.
    const tallies = new Map<string, Tally>();
    let after = 0;
    let ordersRead = 0;
    for (let page = 1; after < begin.max_order_id; page++) {
      const done = ordersRead;
      const result: PageResult = await step.do(`read-page-${page}`, DB_STEP, () =>
        inCompany(deps, orgId, async (pg) => {
          const ids = (await pg.query<{ order_id: number }>(PAGE_SQL, [orgId, firstYear, year, after, begin.max_order_id, PAGE_ORDERS])).rows.map((r) => r.order_id);
          // Nothing left up to the snapshot: end the loop (it cannot happen unless orders were removed).
          if (ids.length === 0) return { last_order_id: begin.max_order_id, orders: 0, tallies: [] };
          const rows = (await pg.query<Tally>(PAGE_TALLIES_SQL, [orgId, ids])).rows;
          await pg.query(PROGRESS_SQL, [orgId, reportId, `reading orders: page ${page} of ${begin.pages}`, page, done + ids.length]);
          return { last_order_id: ids[ids.length - 1]!, orders: ids.length, tallies: rows };
        }),
      );
      after = result.last_order_id;
      ordersRead += result.orders;
      mergeTallies(tallies, result.tallies);
    }

    // 3. build-report: no database, so no retry settings; the date is read inside the step, so it is
    // saved with the report and a replay does not change it.
    const report = await step.do("build-report", async () => buildReport(year, years, todayInPakistan(), [...tallies.values()]));

    // 4. save-report: the draft, waiting for approval. Step 16: the draft is saved FOR the person who
    // started the report, so their membership is read in D1 NOW, in the same step (a replay agrees): a
    // person removed while the run read the orders gets no draft, and the report is cancelled.
    // Step 20: and the company's plan, read in Neon NOW: a subscription cancelled while the report ran stops it here,
    // so it does not finish on a plan the company no longer has.
    const stopped = await step.do("save-report", DB_STEP, () =>
      inCompany(deps, orgId, async (pg) => {
        if ((await currentRole(deps.db, userId, orgId)) === null) {
          await pg.query(STOP_SQL, [orgId, reportId, "cancelled", STARTER_GONE_REASON]);
          return STARTER_GONE_REASON;
        }
        const planEnded = await backgroundRefusal(deps.bindings, orgId);
        if (planEnded) {
          await pg.query(STOP_SQL, [orgId, reportId, "cancelled", planEnded]);
          return planEnded;
        }
        const saved = await pg.query(SAVE_REPORT_SQL, [orgId, reportId, JSON.stringify(report)]);
        if (saved.rowCount === 0) throw new ReportError("The report was stopped before it could be saved.");
        // true, not null: the engine treats a falsy step result as "no result", so a test could not stand in for it.
        return true as const;
      }),
    );
    // A string is why the run stopped. true (or null from a run saved before this change) means go on.
    if (typeof stopped === "string") return { report_id: reportId, outcome: "cancelled", reason: stopped };

    // 5. wait-for-approval. The instance hibernates here. approve_report sends the event; an event
    // sent EARLIER than this point is kept and delivered when the run gets here. A timeout makes
    // waitForEvent throw, and an uncaught throw would fail the whole run, so it is caught here.
    let received: { payload: unknown } | null;
    try {
      // Typed as what approve_report sends, but still checked below: an event is data from outside.
      received = await step.waitForEvent<ApprovalEvent>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      received = null;
    }
    if (!received) return await stop(step, deps, orgId, reportId, "expired", EXPIRED_REASON);
    // An event is data from outside: it must name an approver of THIS company.
    const approved = ApprovalEvent.safeParse(received.payload);
    if (!approved.success || approved.data.approver.orgId !== orgId) {
      return await stop(step, deps, orgId, reportId, "refused", "The approval did not name an admin of this company, so the report was not published.");
    }
    const approval = approved.data;

    // 6. publish: the authority check happens HERE, right before the write.
    const published = await step.do("publish", DB_STEP, () =>
      inCompany(deps, orgId, async (pg) => {
        const row = (await pg.query<{ status: ReportStatus }>(LOCK_REPORT_SQL, [orgId, reportId])).rows[0];
        if (!row) throw new WrongRunError("No such report in this company.");
        // A retry after an attempt that already published (its result was lost): the same answer.
        if (row.status === "published") return { outcome: "published" as const };
        if (row.status !== "awaiting_approval") return { outcome: row.status };
        const refusal = await publishRefusal(deps.db, approval.approver.userId, userId, orgId);
        if (refusal) {
          await pg.query(STOP_SQL, [orgId, reportId, "refused", refusal]);
          return { outcome: "refused" as const, reason: refusal };
        }
        await pg.query(PUBLISH_SQL, [orgId, reportId, approval.approver.userId]);
        return { outcome: "published" as const };
      }),
    );
    return { report_id: reportId, ...published };
  } catch (error) {
    // The run is ending in an error (a step failed for good). Record it, so the report does not
    // stay "running" for ever, then fail the run as before so the engine shows it as errored.
    // Except a run that is not this report's: it records nothing on it.
    if ((error as Error)?.name === "WrongRunError") throw error;
    const reason = (error as Error)?.name === "ReportError" ? (error as Error).message : GENERIC_FAILURE;
    await stop(step, deps, orgId, reportId, "failed", reason).catch(() => undefined);
    throw error;
  }
}

// Why a large report may NOT go on after the person's answer, or null if it may. The answer must name
// the person who started the report in this company (tasks/update checks it too; this is the run's own
// check, because an event is data from outside), that person must still be a member of the company, and
// the answer must be yes. Reads D1 NOW, not a membership remembered from when the report was started.
export async function confirmationRefusal(db: D1Database, payload: unknown, orgId: string, starterId: string): Promise<string | null> {
  const answer = ConfirmationEvent.safeParse(payload);
  if (!answer.success || answer.data.responder.orgId !== orgId || answer.data.responder.userId !== starterId) {
    return "The answer did not come from the person who started this report, so the report was cancelled.";
  }
  if ((await currentRole(db, starterId, orgId)) === null) {
    return "The person who started this report is no longer a member of the company, so the report was cancelled before it read any orders.";
  }
  if (!answer.data.accepted) return "The person declined the larger report, so it was cancelled.";
  return null;
}

// Why the report may NOT be published, or null if it may. Reads D1 NOW, not a role remembered from
// when the report was started or approved: the approver must still be an admin of the company, and
// the person who started the report must still be a member of it.
export async function publishRefusal(db: D1Database, approverId: string, starterId: string, orgId: string): Promise<string | null> {
  const approverRole = await currentRole(db, approverId, orgId);
  if (approverRole === null) return "The person who approved this report is no longer a member of the company, so it was not published.";
  if (approverRole !== "admin") return "The person who approved this report is no longer a company admin, so it was not published.";
  if ((await currentRole(db, starterId, orgId)) === null) {
    return "The person who started this report is no longer a member of the company, so it was not published.";
  }
  return null;
}

// Ends the run without publishing (the report row says why), as one step so a retry does the same.
async function stop(
  step: WorkflowStep,
  deps: ReportDeps,
  orgId: string,
  reportId: string,
  status: "refused" | "expired" | "cancelled" | "failed",
  reason: string,
): Promise<RunResult> {
  const name = { failed: "record-failure", expired: "mark-expired", cancelled: "mark-cancelled", refused: "mark-refused" }[status];
  await step.do(name, DB_STEP, () =>
    inCompany(deps, orgId, async (pg) => {
      await pg.query(STOP_SQL, [orgId, reportId, status, reason.slice(0, 300)]);
      return true;
    }),
  );
  return { report_id: reportId, outcome: status, reason };
}
