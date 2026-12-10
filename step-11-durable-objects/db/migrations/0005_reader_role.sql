-- 0005: what the Worker is allowed to read.
--
-- stockroom_reader is a group role that cannot log in. It may only SELECT the
-- five sales tables and the flat sheet (for compare_designs). No INSERT, UPDATE or
-- DELETE, and no access to schema_migrations or the 1NF/2NF working tables.
-- The Worker logs in as stockroom_app, a member of this group, created with a
-- secret password by scripts/app-role.mjs (a password never goes in a migration).

-- A role belongs to the whole Postgres server, not one database, so create it only
-- if it is missing (a test database on the same server may have made it already).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader') THEN
    CREATE ROLE stockroom_reader NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public, staging TO stockroom_reader;
GRANT SELECT ON
  public.categories, public.customers, public.products, public.orders, public.order_items,
  staging.flat_sales
TO stockroom_reader;
