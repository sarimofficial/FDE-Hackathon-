-- Stockroom Inventory, migration 1: the database roles the Worker uses.
--
-- Roles belong to the whole Postgres server, not to one database, so they are made only if they do not exist
-- yet (the test databases on the development branch share them).
-- - stockroom_reader: may read the business tables (granted table by table in the next migrations).
-- - stockroom_writer: may add rows and change the few columns a tool is allowed to change; never DELETE or TRUNCATE.
-- - stockroom_app: the login Hyperdrive connects as. It is both of the above and nothing more: no BYPASSRLS, so
--   row-level security applies to every query it runs.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader') THEN
    CREATE ROLE stockroom_reader NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_writer') THEN
    CREATE ROLE stockroom_writer NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_reader, stockroom_writer;
GRANT stockroom_reader, stockroom_writer TO stockroom_app;
