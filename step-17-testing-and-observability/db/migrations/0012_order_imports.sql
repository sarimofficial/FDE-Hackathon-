-- 0012: bulk order imports (step 12).
--
-- bulk_import_orders records one row in public.imports and sends the CSV rows to a queue in
-- batches of 50. The Worker's queue consumer then writes, for every CSV row, one row in
-- public.import_rows: the order it created, or why the row failed. Both tables live in every
-- tenant database (shared and dedicated) under the same forced row-level security as every
-- other business table, so a company sees and writes only its own imports.
--
-- Idempotency (a queue delivers a message AT LEAST once): the primary key of import_rows is
-- (org_id, import_id, row_no), and the consumer writes a row's order and its import_rows row
-- in the SAME transaction. So a CSV row can be recorded only once, and its order exists only
-- if that record committed. A retried message finds its rows already recorded and skips them.
--
-- - imports.status: queued (sent, nothing processed yet), running (some batches done),
--   finished (every row is recorded, created or failed), refused (the person who started it
--   was removed from the company or is no longer an admin; the remaining batches were stopped)
--   or failed (the queue could not be reached, so nothing was sent and nothing was imported).
-- - imports.stopped_reason: why it was refused or failed, in words for the model and the user.
-- - import_rows.row_no: the row's number in the CSV as a spreadsheet shows it (the header is
--   row 1, so the first data row is 2).
-- - import_rows.reason_code and reason: for a failed row, a short code (for summaries) and
--   the sentence the user reads.
CREATE TABLE public.imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  created_by     text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  batches        integer     NOT NULL CHECK (batches BETWEEN 1 AND 20),
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished', 'refused', 'failed')),
  stopped_reason text        CHECK (char_length(stopped_reason) <= 300),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK ((status IN ('refused', 'failed')) = (stopped_reason IS NOT NULL)),
  CHECK ((status IN ('finished', 'refused', 'failed')) = (finished_at IS NOT NULL))
);
-- get_import_status without an ID shows the caller's latest import.
CREATE INDEX imports_by_person ON public.imports (org_id, created_by, created_at DESC);

CREATE TABLE public.import_rows (
  org_id      text        NOT NULL,
  import_id   uuid        NOT NULL,
  row_no      integer     NOT NULL CHECK (row_no >= 2),
  outcome     text        NOT NULL CHECK (outcome IN ('created', 'failed')),
  order_no    text,
  reason_code text        CHECK (reason_code ~ '^[a-z_]{1,40}$'),
  reason      text        CHECK (char_length(reason) <= 300),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  -- A created row names its order (in the same company); a failed row says why.
  FOREIGN KEY (org_id, order_no) REFERENCES public.orders (org_id, order_no),
  CHECK ((outcome = 'created') = (order_no IS NOT NULL)),
  CHECK ((outcome = 'failed') = (reason IS NOT NULL AND reason_code IS NOT NULL))
);

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.imports FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.import_rows FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads both tables (get_import_status). The tool inserts an import; the consumer
-- locks it while it writes a batch (SELECT ... FOR UPDATE needs the UPDATE right), moves its
-- status along, and inserts the row records. No DELETE, and no TRUNCATE for anyone
-- (row-level security does not cover TRUNCATE).
GRANT SELECT ON public.imports, public.import_rows TO stockroom_reader;
GRANT INSERT, UPDATE ON public.imports TO stockroom_writer;
GRANT INSERT ON public.import_rows TO stockroom_writer;
REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
