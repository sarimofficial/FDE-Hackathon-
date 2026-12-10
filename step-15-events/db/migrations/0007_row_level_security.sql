-- 0007: ROW-LEVEL SECURITY. The database itself keeps each company's rows apart.
--
-- Until now, only the tools' own "WHERE org_id = $1" did that, so one forgotten
-- filter would leak another company's sales. Now every table with an org_id has a
-- policy, and Postgres applies it to every query, whoever wrote it:
--
-- - USING decides which rows a query may SEE (and update or delete).
-- - WITH CHECK decides which rows it may WRITE: an insert for another company fails.
-- - The company comes from app.tenant_id, which forTenant (src/tenant.ts) sets per
--   transaction from the verified token. current_setting(..., true) returns NULL
--   when nothing is set, and "org_id = NULL" is never true: a query that forgot to
--   set the company sees nothing and can write nothing. It fails CLOSED.
-- - FORCE applies the policies to the tables' owner too, so the scripts that run as
--   the owner set the company the same way. (On Neon, neondb_owner is in
--   neon_superuser, which has BYPASSRLS and skips policies anyway; the Worker's role,
--   stockroom_app, has NOBYPASSRLS, which a test checks.)
-- - The policy is for ALL roles, not only stockroom_app, so a future role cannot
--   slip past it by not being listed.
--
-- The staging tables (the flat sheet and the 1NF/2NF steps) hold company rows too,
-- so they get the same policy.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY company_rows ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;
