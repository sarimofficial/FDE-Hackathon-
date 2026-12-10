-- 0006: the Worker's login role, made here in SQL, and what it may write.
--
-- Why SQL and not the Neon console: a role made in the console or API joins
-- neon_superuser, which has BYPASSRLS (it skips every row-level security policy)
-- and may read and write every table. stockroom_app is made here with none of that.
-- It has no password in this file: scripts/app-role.mjs sets one (a password never
-- goes in a migration), and scripts/hyperdrive.mjs hands it to Hyperdrive.
--
-- Roles belong to the whole Postgres server, not one database, so each is created
-- only if missing (the test databases share the server with the real one).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_writer') THEN
    CREATE ROLE stockroom_writer NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

-- stockroom_writer may add orders and their lines, which is all create_order does.
-- No UPDATE or DELETE: nothing in this step changes or removes a sale.
-- The order_id is GENERATED ALWAYS AS IDENTITY, which needs no sequence right.
GRANT USAGE ON SCHEMA public TO stockroom_writer;
GRANT INSERT ON public.orders, public.order_items TO stockroom_writer;

GRANT stockroom_reader, stockroom_writer TO stockroom_app;

-- Row-level security does not apply to TRUNCATE, so nobody gets that right: not
-- the Worker, and not the owner (who has it by default as the tables' owner).
REVOKE TRUNCATE ON
  public.categories, public.customers, public.products, public.orders, public.order_items,
  staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
