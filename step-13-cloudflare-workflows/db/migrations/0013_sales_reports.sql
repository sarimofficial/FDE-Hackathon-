-- 0013: year-end sales reports (step 13).
--
-- start_sales_report records one row here and starts a Cloudflare Workflow run for it. The Workflow
-- (src/reports/workflow.ts) reads the year's orders in pages, writes the finished report into this
-- row, waits for an admin's approval, and then publishes it. The row is how a person (and the model)
-- sees what the run is doing: the Workflow engine keeps the run's own state, but it cannot be queried
-- by company, so the business state lives here, in Neon, under the same forced row-level security as
-- every other business table. The run's ID (report_id) is also the Workflow instance's ID.
--
-- Every step of the run updates this row with an idempotent statement (same input, same result),
-- because a step can be retried or replayed after a crash.
--
-- - status: queued (recorded, the run has not started), running (reading orders and computing),
--   awaiting_approval (the report is saved as a draft and the run waits for an admin),
--   published (an admin approved it and was still an admin when it was published),
--   refused (the approver was no longer an admin, or the starter was no longer a member, at the
--   moment of publishing: the report was NOT published), expired (nobody approved in time) or
--   failed (a step kept failing, or the Workflow could not be started).
-- - stage: the step the run is at, in words, for get_report_status.
-- - report: the finished report (totals, by month, top products, top customers) as JSON.
--   It is kept while awaiting_approval and when published; a run that stops without publishing
--   leaves it empty.
-- - approved_by: the admin whose approval published it. stopped_reason: why a run stopped without
--   publishing, in words for the model and the user.
CREATE TABLE public.sales_reports (
  org_id         text        NOT NULL,
  report_id      uuid        NOT NULL,
  created_by     text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  year           integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status         text        NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  stage          text        NOT NULL DEFAULT 'queued' CHECK (char_length(stage) <= 100),
  pages_read     integer     NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  orders_read    integer     NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  report         jsonb,
  approved_by    text,
  published_at   timestamptz,
  stopped_reason text        CHECK (char_length(stopped_reason) <= 300),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- A report exists once the run has saved it, and only then.
  CHECK ((status IN ('awaiting_approval', 'published')) = (report IS NOT NULL)),
  CHECK ((status = 'published') = (published_at IS NOT NULL AND approved_by IS NOT NULL)),
  CHECK ((status IN ('refused', 'expired', 'failed')) = (stopped_reason IS NOT NULL)),
  CHECK ((status IN ('published', 'refused', 'expired', 'failed')) = (finished_at IS NOT NULL))
);
-- get_report_status without an ID shows the caller's latest report; start_sales_report counts the
-- company's runs that are still going.
CREATE INDEX sales_reports_by_person ON public.sales_reports (org_id, created_by, created_at DESC);
CREATE INDEX sales_reports_by_status ON public.sales_reports (org_id, status);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.sales_reports FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads it (get_report_status, and the Workflow when it reads orders). The tool inserts a
-- report; the Workflow locks it (SELECT ... FOR UPDATE needs the UPDATE right) and moves it along.
-- No DELETE, and no TRUNCATE for anyone (row-level security does not cover TRUNCATE).
GRANT SELECT ON public.sales_reports TO stockroom_reader;
GRANT INSERT, UPDATE ON public.sales_reports TO stockroom_writer;
REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
