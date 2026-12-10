// The year-end sales report as a Cloudflare Workflow (step 13).
//
// A Workflow is one job written as NAMED STEPS. The engine saves each step's result, so after a
// crash, a redeploy or a long wait the run replays the saved results and carries on with the first
// step that has not finished. A step that throws is retried (the retry settings below); a step that
// finished is never run again. The run is started by start_sales_report, and its ID is the report's
// ID. It ends in one of these outcomes: published, refused, expired or failed.
//
// The steps, in order:
//   begin             lock the report row, check it is this company's and this person's, take a
//                     snapshot (the newest order of the year), and mark the report running
//   read-page-1..N    read the year's orders 250 at a time and total each page by month, product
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
import { tierOf } from "../tenancy/context";
import { salesDatabaseFor } from "../tenancy/router";
import { forTenant } from "../tenant";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalEvent,
  buildReport,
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
import { BEGIN_RUN_SQL, LOCK_REPORT_SQL, PROGRESS_SQL, PUBLISH_SQL, SAVE_REPORT_SQL, STOP_SQL } from "./store";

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
  outcome: ReportStatus; // published, refused or expired (failed ends the run as an error instead)
  reason?: string;
}

// The company's database, by the tenant router (it fails closed: a dedicated company whose binding
// is missing is never sent to the shared database), then ONE transaction as that company.
async function inCompany<T>(deps: ReportDeps, orgId: string, work: (pg: Client) => Promise<T>): Promise<T> {
  const route = salesDatabaseFor(deps.bindings, await tierOf(deps.db, orgId));
  if (!route.ok) throw new ReportError("The company's sales database is not available, so the report could not be made.");
  return forTenant(route.connectionString, { orgId }, work, { readOnly: false });
}

export async function runSalesReport(event: WorkflowEvent<ReportParams>, step: WorkflowStep, deps: ReportDeps): Promise<RunResult> {
  // The params were stored by the engine and outlive the request that made them: check them again.
  // Without a valid envelope there is no company to record anything on, so the run just ends.
  const parsed = ReportParams.safeParse(event.payload);
  if (!parsed.success) throw new NonRetryableError("The run's parameters are not a valid sales report request.");
  const { envelope, report_id: reportId, year } = parsed.data;
  const { orgId, userId } = envelope;

  try {
    // 1. begin
    const begin = await step.do("begin", DB_STEP, () =>
      inCompany(deps, orgId, async (pg) => {
        const row = (await pg.query<{ created_by: string; year: number; status: ReportStatus }>(LOCK_REPORT_SQL, [orgId, reportId])).rows[0];
        // Row-level security shows only this company's reports, so another company's ID is "no such report".
        if (!row) throw new WrongRunError("No such report in this company.");
        if (row.created_by !== userId || row.year !== year) throw new WrongRunError("This report was not started by the person named in the run.");
        // Already finished (a replay after the end): nothing to do, and the row is left as it is.
        if (REPORT_TERMINAL.includes(row.status)) return { stop: row.status, max_order_id: 0, pages: 0 };
        const snapshot = (await pg.query<{ max_order_id: number; orders: number }>(SNAPSHOT_SQL, [orgId, year])).rows[0]!;
        const pages = Math.ceil(snapshot.orders / PAGE_ORDERS);
        if (pages > MAX_PAGES) {
          throw new ReportError(
            `${year} has ${snapshot.orders} orders, more than the ${MAX_PAGES * PAGE_ORDERS} one report can read. Nothing was published.`,
          );
        }
        await pg.query(BEGIN_RUN_SQL, [orgId, reportId, "starting"]);
        return { stop: null, max_order_id: snapshot.max_order_id, pages };
      }),
    );
    if (begin.stop) return { report_id: reportId, outcome: begin.stop };

    // 2. read-page-1 .. read-page-N: the page number comes from the earlier results, so a replay
    // names the same steps in the same order and the saved results are found.
    const tallies = new Map<string, Tally>();
    let after = 0;
    let ordersRead = 0;
    for (let page = 1; after < begin.max_order_id; page++) {
      const done = ordersRead;
      const result: PageResult = await step.do(`read-page-${page}`, DB_STEP, () =>
        inCompany(deps, orgId, async (pg) => {
          const ids = (await pg.query<{ order_id: number }>(PAGE_SQL, [orgId, year, after, begin.max_order_id, PAGE_ORDERS])).rows.map((r) => r.order_id);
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
    const report = await step.do("build-report", async () => buildReport(year, todayInPakistan(), [...tallies.values()]));

    // 4. save-report: the draft, waiting for approval.
    await step.do("save-report", DB_STEP, () =>
      inCompany(deps, orgId, async (pg) => {
        const saved = await pg.query(SAVE_REPORT_SQL, [orgId, reportId, JSON.stringify(report)]);
        if (saved.rowCount === 0) throw new ReportError("The report was stopped before it could be saved.");
        return true;
      }),
    );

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
  status: "refused" | "expired" | "failed",
  reason: string,
): Promise<RunResult> {
  const name = status === "failed" ? "record-failure" : status === "expired" ? "mark-expired" : "mark-refused";
  await step.do(name, DB_STEP, () =>
    inCompany(deps, orgId, async (pg) => {
      await pg.query(STOP_SQL, [orgId, reportId, status, reason.slice(0, 300)]);
      return true;
    }),
  );
  return { report_id: reportId, outcome: status, reason };
}
