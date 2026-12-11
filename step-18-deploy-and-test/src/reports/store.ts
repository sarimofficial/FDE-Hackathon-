// The sales_reports table (db/migrations/0013_sales_reports.sql and 0014_report_tasks.sql) and the SQL around it, shared by the
// tools (start a report, show its status, approve it), the task methods (src/tasks.ts) and the Workflow's steps.
//
// Every statement runs through forTenant (src/tenant.ts), so row-level security limits it to the
// company in app.tenant_id, and every statement also filters by org_id itself (the query check in
// test/data-matrix.test.ts runs these fixed queries with and without the policies).
//
// Every UPDATE the Workflow makes is IDEMPOTENT: it names the states it may start from and sets the
// same values however many times it runs, so a step that is retried or replayed does no harm.
import type { Client } from "pg";
import { MAX_ACTIVE_REPORTS, REPORT_TERMINAL, Report, type ReportStatus } from "./report";

export const INSERT_REPORT_SQL = `
  INSERT INTO public.sales_reports (org_id, report_id, created_by, year, years)
  VALUES ($1, $2, $3, $4, $5)`;

// How many of the company's reports are still going (start_sales_report refuses a sixth).
export const COUNT_ACTIVE_SQL = `
  SELECT count(*)::int AS active FROM public.sales_reports
  WHERE org_id = $1 AND status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')`;

// The Workflow could not be started after the report was recorded: no run exists, so say so.
export const FAIL_START_SQL = `
  UPDATE public.sales_reports SET status = 'failed', stage = 'failed', stopped_reason = $3, finished_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'queued'`;

// The first thing every step that changes the row does: the report, LOCKED until the transaction
// ends. A retried step, or two steps of one run that overlap, take turns and see each other's work.
export const LOCK_REPORT_SQL = `
  SELECT created_by, year, years, status FROM public.sales_reports
  WHERE org_id = $1 AND report_id = $2 FOR UPDATE`;

// The run has counted the orders. A one-year report goes on at once (status running); a larger one
// stops here, awaiting_confirmation, until the person who started it answers. $4 is the status.
export const BEGIN_RUN_SQL = `
  UPDATE public.sales_reports SET status = $4, stage = $3, orders_total = $5::int
  WHERE org_id = $1 AND report_id = $2 AND status IN ('queued', 'running', 'awaiting_confirmation')`;

// The person confirmed the large report: the run goes on reading. Only from awaiting_confirmation, so a
// task cancelled while it waited stays cancelled.
export const CONFIRMED_SQL = `
  UPDATE public.sales_reports SET status = 'running', stage = 'confirmed, reading orders'
  WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_confirmation'`;

export const PROGRESS_SQL = `
  UPDATE public.sales_reports SET stage = $3, pages_read = $4, orders_read = $5
  WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;

// The report is finished and saved as a DRAFT: it waits for an admin. Saving it again changes nothing.
export const SAVE_REPORT_SQL = `
  UPDATE public.sales_reports
  SET status = 'awaiting_approval', stage = 'waiting for an admin to approve it', report = $3::jsonb
  WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`;

// Publishing: only from awaiting_approval, naming the admin whose approval it was.
export const PUBLISH_SQL = `
  UPDATE public.sales_reports
  SET status = 'published', stage = 'published', approved_by = $3, published_at = now(), finished_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`;

// The run ends WITHOUT publishing (refused, expired, cancelled or failed), with the reason. The draft is
// dropped from the row: a report nobody approved is not kept around as if it were real.
export const STOP_SQL = `
  UPDATE public.sales_reports
  SET status = $3, stage = $3, stopped_reason = $4, report = NULL, finished_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval')`;

// tasks/cancel: the person stops a task that is still working or waiting for their answer. A report
// that is already saved (awaiting_approval) or finished is not touched: its task has completed.
export const CANCEL_SQL = `
  UPDATE public.sales_reports
  SET status = 'cancelled', stage = 'cancelled', stopped_reason = $3, report = NULL, finished_at = now()
  WHERE org_id = $1 AND report_id = $2 AND status IN ('queued', 'running', 'awaiting_confirmation')`;

// get_report_status and approve_report: one report. With an ID, any report of the CALLER'S COMPANY
// (an admin has to see a report someone else started, to approve it); without one, the caller's own
// latest. Another company's report is not there at all: row-level security hides it.
export const FIND_REPORT_SQL = `
  SELECT report_id, created_by, year, years, status, stage, pages_read, orders_read, orders_total, report,
         created_at, published_at, finished_at, stopped_reason
  FROM public.sales_reports
  WHERE org_id = $1
    AND (($2::uuid IS NOT NULL AND report_id = $2::uuid) OR ($2::uuid IS NULL AND created_by = $3))
  ORDER BY created_at DESC LIMIT 1`;

// Two start_sales_report calls at the same moment take turns (a transaction-level advisory lock on the
// company, like create_order's order numbers), so the company can never go over its limit.
export const LOCK_REPORTS_SQL = "SELECT pg_advisory_xact_lock(hashtext('sales_reports:' || $1))";

// Records a new report, unless the company already has MAX_ACTIVE_REPORTS going (then false, and
// nothing is recorded). The row exists BEFORE the Workflow is started, so the run always finds it.
export async function reserveReport(db: Client, orgId: string, reportId: string, userId: string, year: number, years = 1): Promise<boolean> {
  await db.query(LOCK_REPORTS_SQL, [orgId]);
  const active = (await db.query<{ active: number }>(COUNT_ACTIVE_SQL, [orgId])).rows[0]!.active;
  if (active >= MAX_ACTIVE_REPORTS) return false;
  await db.query(INSERT_REPORT_SQL, [orgId, reportId, userId, year, years]);
  return true;
}

// true when the task was still going and is now cancelled; false when there was nothing to cancel.
export async function cancelReport(db: Client, orgId: string, reportId: string, reason: string): Promise<boolean> {
  return ((await db.query(CANCEL_SQL, [orgId, reportId, reason])).rowCount ?? 0) > 0;
}

export async function failStart(db: Client, orgId: string, reportId: string, reason: string): Promise<void> {
  await db.query(FAIL_START_SQL, [orgId, reportId, reason]);
}

export interface ReportRow {
  report_id: string;
  created_by: string;
  year: number;
  years: number;
  status: ReportStatus;
  stage: string;
  pages_read: number;
  orders_read: number;
  orders_total: number | null;
  report: unknown;
  created_at: Date;
  published_at: Date | null;
  finished_at: Date | null;
  stopped_reason: string | null;
}

// null when the caller's company has no such report (another company's looks the same).
export async function findReport(db: Client, orgId: string, userId: string, reportId: string | null): Promise<ReportRow | null> {
  return (await db.query<ReportRow>(FIND_REPORT_SQL, [orgId, reportId, userId])).rows[0] ?? null;
}

// What get_report_status tells the model about a report, without the engine's side of it.
export interface ReportView {
  report_id: string;
  year: number;
  years: number;
  status: ReportStatus;
  finished: boolean;
  stage: string;
  pages_read: number;
  orders_read: number;
  orders_total: number | null;
  started_at: string;
  finished_at: string | null;
  published_at: string | null;
  stopped_reason: string | null;
  // The draft while it waits for approval, and the report once published; empty otherwise.
  report: Report | null;
}

export function viewOf(row: ReportRow): ReportView {
  const parsed = Report.safeParse(row.report);
  return {
    report_id: row.report_id,
    year: row.year,
    years: row.years,
    status: row.status,
    finished: REPORT_TERMINAL.includes(row.status),
    stage: row.stage,
    pages_read: row.pages_read,
    orders_read: row.orders_read,
    orders_total: row.orders_total,
    started_at: row.created_at.toISOString(),
    finished_at: row.finished_at ? row.finished_at.toISOString() : null,
    published_at: row.published_at ? row.published_at.toISOString() : null,
    stopped_reason: row.stopped_reason,
    report: parsed.success ? parsed.data : null,
  };
}
