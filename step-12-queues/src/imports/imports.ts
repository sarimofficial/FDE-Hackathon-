// The imports tables (db/migrations/0012_order_imports.sql) and the SQL around them, shared by
// the tools (start an import, report its status) and the queue consumers.
//
// Every statement runs through forTenant (src/tenant.ts), so row-level security limits it to the
// company in app.tenant_id, and every statement also filters by org_id itself (the query check in
// test/data-matrix.test.ts runs these fixed queries with and without the policies).
import type { Client } from "pg";

export type ImportStatus = "queued" | "running" | "finished" | "refused" | "failed";
// Nothing more will happen to an import in one of these states.
export const TERMINAL: readonly ImportStatus[] = ["finished", "refused", "failed"];

export const INSERT_IMPORT_SQL = `
  INSERT INTO public.imports (org_id, import_id, created_by, total_rows, batches)
  VALUES ($1, $2, $3, $4, $5)`;

// The queue could not be reached after the import was recorded: nothing was sent.
export const FAIL_IMPORT_SQL = `
  UPDATE public.imports SET status = 'failed', stopped_reason = $3, finished_at = now()
  WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`;

// The consumer's first step for a message: the import, LOCKED until the transaction ends. Two
// copies of the same message (at-least-once delivery) or two messages of one import therefore take
// turns, and the second sees what the first recorded.
export const LOCK_IMPORT_SQL = `
  SELECT created_by, status, total_rows FROM public.imports
  WHERE org_id = $1 AND import_id = $2 FOR UPDATE`;

export const RECORDED_ROWS_SQL = `
  SELECT row_no FROM public.import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY ($3::int[])`;

// Several failed rows at once (row numbers, reason codes and reasons, as three parallel arrays).
export const INSERT_FAILED_ROWS_SQL = `
  INSERT INTO public.import_rows (org_id, import_id, row_no, outcome, reason_code, reason)
  SELECT $1, $2, t.row_no, 'failed', t.code, t.reason FROM unnest($3::int[], $4::text[], $5::text[]) AS t(row_no, code, reason)`;


// The person who started the import is no longer allowed to import orders: stop it, with the reason.
export const REFUSE_IMPORT_SQL = `
  UPDATE public.imports SET status = 'refused', stopped_reason = $3, finished_at = now()
  WHERE org_id = $1 AND import_id = $2 AND status IN ('queued', 'running')`;

// After a batch: finished when every row of the file is recorded, otherwise running.
export const ADVANCE_IMPORT_SQL = `
  WITH n AS (SELECT count(*)::int AS recorded FROM public.import_rows WHERE org_id = $1 AND import_id = $2)
  UPDATE public.imports i SET
    status = CASE WHEN n.recorded >= i.total_rows THEN 'finished' ELSE 'running' END,
    finished_at = CASE WHEN n.recorded >= i.total_rows THEN now() ELSE NULL END
  FROM n
  WHERE i.org_id = $1 AND i.import_id = $2 AND i.status IN ('queued', 'running')
  RETURNING i.status`;

// get_import_status: one of the CALLER's imports (created_by), or their latest.
export const FIND_IMPORT_SQL = `
  SELECT import_id, status, total_rows, batches, stopped_reason, created_at, finished_at,
         (SELECT count(*) FROM public.import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.outcome = 'created')::int AS created,
         (SELECT count(*) FROM public.import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.outcome = 'failed')::int AS failed
  FROM public.imports i
  WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
  ORDER BY i.created_at DESC LIMIT 1`;

// The failures grouped by reason: how many, the first row numbers, and one example sentence.
export const FAILURE_GROUPS_SQL = `
  SELECT reason_code AS code, count(*)::int AS rows,
         (array_agg(row_no ORDER BY row_no))[1:10] AS example_rows,
         (array_agg(reason ORDER BY row_no))[1] AS example_reason
  FROM public.import_rows
  WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
  GROUP BY reason_code ORDER BY count(*) DESC, reason_code LIMIT 8`;

export async function startImport(db: Client, orgId: string, importId: string, userId: string, totalRows: number, batches: number): Promise<void> {
  await db.query(INSERT_IMPORT_SQL, [orgId, importId, userId, totalRows, batches]);
}

export async function failImport(db: Client, orgId: string, importId: string, reason: string): Promise<void> {
  await db.query(FAIL_IMPORT_SQL, [orgId, importId, reason]);
}

export interface FailureGroup {
  code: string;
  rows: number;
  example_rows: number[];
  example_reason: string;
}

export interface ImportReport {
  import_id: string;
  status: ImportStatus;
  finished: boolean;
  total_rows: number;
  rows_created: number;
  rows_failed: number;
  rows_waiting: number; // not recorded yet: still queued, being processed, or never run (refused)
  batches: number;
  started_at: string;
  finished_at: string | null;
  stopped_reason: string | null;
  failures: FailureGroup[];
}

// null when the caller has no such import (another person's and another company's look the same).
export async function importReport(db: Client, orgId: string, userId: string, importId: string | null): Promise<ImportReport | null> {
  const found = (
    await db.query<{
      import_id: string;
      status: ImportStatus;
      total_rows: number;
      batches: number;
      stopped_reason: string | null;
      created_at: Date;
      finished_at: Date | null;
      created: number;
      failed: number;
    }>(FIND_IMPORT_SQL, [orgId, userId, importId])
  ).rows[0];
  if (!found) return null;
  const failures = found.failed > 0 ? (await db.query<FailureGroup>(FAILURE_GROUPS_SQL, [orgId, found.import_id])).rows : [];
  return {
    import_id: found.import_id,
    status: found.status,
    finished: TERMINAL.includes(found.status),
    total_rows: found.total_rows,
    rows_created: found.created,
    rows_failed: found.failed,
    rows_waiting: found.total_rows - found.created - found.failed,
    batches: found.batches,
    started_at: found.created_at.toISOString(),
    finished_at: found.finished_at ? found.finished_at.toISOString() : null,
    stopped_reason: found.stopped_reason,
    failures,
  };
}
