-- Stockroom Inventory, migration 5: plans and payments (from step 20).
--
-- Three tables, all in the SHARED database and all under forced row-level security like every other table:
-- - company_plan: each company's plan (free, pro, team), as Stripe last said it. No row means the free plan.
-- - checkout_sessions: every Stripe Checkout session the server created, recorded against the company of the
--   signed-in admin who asked for it. When Stripe's webhook arrives it names only the session, and this record
--   (never the session's metadata, never anything a client sent) says which company it is for.
-- - billing_events: every Stripe event applied, by Stripe's event ID, so a repeated delivery changes nothing.
--
-- Billing is the operator's data, not the company's inventory data, so it stays in the shared database even for a
-- company on the dedicated tier (src/billing/store.ts reads it through the shared Hyperdrive config).
--
-- The webhook comes with NO signed-in user, so app.tenant_id is not set and the company policies hide every row.
-- It finds the company with ONE narrow lookup (src/tenant.ts, companyForStripe): it sets app.stripe_checkout (or
-- app.stripe_subscription) to the ID from the verified event, and the lookup policies below show it the single row
-- whose ID equals that setting, and only to SELECT. Then it sets the tenant to that company and works as usual.
CREATE TABLE public.company_plan (
  org_id                 text        PRIMARY KEY,
  plan                   text        NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  status                 text        NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     text        CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,100}$'),
  stripe_subscription_id text        UNIQUE CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
  -- The `created` time (Unix seconds) of the Stripe event behind the current plan. An event older than this is
  -- ignored, so a late, out-of-order delivery can never undo a newer change.
  event_created          bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.checkout_sessions (
  session_id   text        PRIMARY KEY CHECK (session_id ~ '^cs_[A-Za-z0-9_]{1,200}$'),
  org_id       text        NOT NULL,
  plan         text        NOT NULL CHECK (plan IN ('pro', 'team')),
  created_by   text        NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 100),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX checkout_sessions_by_company ON public.checkout_sessions (org_id, created_at DESC);

CREATE TABLE public.billing_events (
  event_id    text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,200}$'),
  org_id      text        NOT NULL,
  type        text        NOT NULL CHECK (char_length(type) BETWEEN 1 AND 100),
  created     bigint      NOT NULL,
  outcome     text        NOT NULL CHECK (outcome IN ('applied', 'older', 'ignored')),
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plan FORCE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;

CREATE POLICY company_rows ON public.company_plan FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON public.checkout_sessions FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON public.billing_events FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The two narrow lookups: SELECT only, one row, only while the setting holds that row's Stripe ID.
CREATE POLICY stripe_checkout_lookup ON public.checkout_sessions FOR SELECT TO PUBLIC
  USING (session_id = current_setting('app.stripe_checkout', true));
CREATE POLICY stripe_subscription_lookup ON public.company_plan FOR SELECT TO PUBLIC
  USING (stripe_subscription_id = current_setting('app.stripe_subscription', true));

GRANT SELECT ON public.company_plan, public.checkout_sessions, public.billing_events TO stockroom_reader;
GRANT INSERT, UPDATE ON public.company_plan TO stockroom_writer;
GRANT INSERT, UPDATE (completed_at) ON public.checkout_sessions TO stockroom_writer;
GRANT INSERT ON public.billing_events TO stockroom_writer;
REVOKE DELETE, TRUNCATE ON public.company_plan, public.checkout_sessions, public.billing_events
  FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
