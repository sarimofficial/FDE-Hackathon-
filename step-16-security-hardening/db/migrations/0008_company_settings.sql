-- 0008: each company's own settings (step 07, prompt 5).
--
-- One row per company, keyed by org_id, under the same forced row-level security as
-- every other business table: a company sees and writes only its own row, whichever
-- database (shared or dedicated) it lives in. A company with no row yet uses the
-- defaults below; the first update_company_settings call writes its row.
--
-- - currency: the ISO 4217 code the company's prices are recorded in. Changing it
--   relabels amounts; it does not convert them.
-- - fiscal_year_start_month: 1 to 12. Pakistan's fiscal year starts in July (7).
-- - large_order_threshold: an order total at or above this counts as a large sale.
-- - updated_by: the Better Auth user ID of the admin who last changed it (for audit).
CREATE TABLE public.company_settings (
  org_id                  text PRIMARY KEY,
  currency                text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  large_order_threshold   numeric(14, 2) NOT NULL DEFAULT 100000 CHECK (large_order_threshold > 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.company_settings FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads settings, and the admin-only tool inserts or updates its own
-- company's row (the role check is in the tool; the policy keeps it to one company).
-- No DELETE, and no TRUNCATE for anyone (row-level security does not cover it).
GRANT SELECT ON public.company_settings TO stockroom_reader;
GRANT INSERT, UPDATE ON public.company_settings TO stockroom_writer;
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
