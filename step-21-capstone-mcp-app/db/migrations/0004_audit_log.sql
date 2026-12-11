-- Stockroom Inventory, migration 4: the audit log of tool calls (from step 16).
--
-- One row per tool call: who (a person's user ID, or a named service identity for work with no person behind
-- it), through which client app, which tool, when, and how it ended. It holds NO arguments and NO results:
-- arguments can carry emails, CSV text and customer names, and a log is the wrong place for personal data or
-- for anything a secret might hide in. The outcome is one word from a fixed list.
--
-- Append-only for the Worker: it may INSERT and SELECT, never UPDATE or DELETE, so an agent (or someone who
-- takes over the Worker's database role) cannot rewrite what it did. Row-level security keeps each company's
-- rows to itself, like every other table.
CREATE TABLE public.audit_log (
  org_id     text        NOT NULL,
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  at         timestamptz NOT NULL DEFAULT now(),
  actor_kind text        NOT NULL CHECK (actor_kind IN ('person', 'service')),
  actor      text        NOT NULL CHECK (char_length(actor) BETWEEN 1 AND 100),
  client_id  text        CHECK (client_id IS NULL OR char_length(client_id) <= 300),
  tool       text        NOT NULL CHECK (tool ~ '^[a-z0-9_./-]{1,64}$'),
  outcome    text        NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'confirmation_needed', 'cancelled', 'rate_limited')),
  request_id text        NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, id)
);
CREATE INDEX audit_log_by_time ON public.audit_log (org_id, at DESC);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.audit_log FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON public.audit_log TO stockroom_reader;
GRANT INSERT ON public.audit_log TO stockroom_writer;
REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_log FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
