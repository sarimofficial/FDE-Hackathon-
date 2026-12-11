-- Stockroom Inventory, migration 3: per-company settings. One row per company, made the first time a manager
-- changes a setting; until then the defaults apply (PKR, and every purchase order of 50,000 or more needs a
-- manager's approval). The Worker caches a company's row in Workers KV for five minutes (src/settings.ts).
CREATE TABLE public.company_settings (
  org_id                text           PRIMARY KEY,
  currency              text           NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  po_approval_threshold numeric(14, 2) NOT NULL DEFAULT 50000 CHECK (po_approval_threshold >= 0),
  updated_at            timestamptz    NOT NULL DEFAULT now(),
  updated_by            text           NOT NULL
);
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.company_settings FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT ON public.company_settings TO stockroom_reader;
GRANT INSERT, UPDATE ON public.company_settings TO stockroom_writer;
REVOKE DELETE, TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
