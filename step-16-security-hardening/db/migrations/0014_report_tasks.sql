-- 0014: sales reports as MCP tasks (step 14).
--
-- Step 13's report becomes an MCP task: the task ID is the report ID (one task is one Workflow run),
-- and tasks/get, tasks/update and tasks/cancel are answered from this row. Three things are new:
--
-- - years: how many calendar years the report covers, ending with `year` (1 to 3). A report that covers
--   MORE than one year is a large one: the run stops after counting the orders and waits for the person
--   who started it to confirm (task status input_required), so nobody pays for a big read by accident.
-- - status awaiting_confirmation: the run is waiting for that answer. orders_total is how many orders the
--   report would read, so the question can say so.
-- - status cancelled: the person cancelled the task, declined the large report, or was removed from the
--   company while the run waited for their answer. stopped_reason says which, in words.
--
-- The CHECK constraints of 0013 name the old list of statuses, so they are replaced. Their names were
-- made by Postgres, so they are found by what they check rather than by name.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.sales_reports'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%status%')
  LOOP
    EXECUTE format('ALTER TABLE public.sales_reports DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.sales_reports
  ADD COLUMN years        integer NOT NULL DEFAULT 1 CHECK (years BETWEEN 1 AND 3),
  ADD COLUMN orders_total integer CHECK (orders_total >= 0);

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (status IN
    ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'cancelled', 'failed')),
  -- A report exists once the run has saved it, and only then.
  ADD CONSTRAINT sales_reports_report_check CHECK ((status IN ('awaiting_approval', 'published')) = (report IS NOT NULL)),
  ADD CONSTRAINT sales_reports_published_check CHECK ((status = 'published') = (published_at IS NOT NULL AND approved_by IS NOT NULL)),
  ADD CONSTRAINT sales_reports_reason_check CHECK ((status IN ('refused', 'expired', 'cancelled', 'failed')) = (stopped_reason IS NOT NULL)),
  ADD CONSTRAINT sales_reports_finished_check CHECK ((status IN ('published', 'refused', 'expired', 'cancelled', 'failed')) = (finished_at IS NOT NULL));
