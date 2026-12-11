-- 0015: the events outbox (step 15).
--
-- An event (order.created, sales.threshold_reached) is written to this table IN THE SAME TRANSACTION as
-- the change that caused it (the transactional outbox pattern, src/events/outbox.ts):
--   - the order commits, so its event commits with it: nothing can be lost between "saved" and "sent";
--   - the order rolls back, so its event rolls back with it: an order that never existed is never announced.
-- After the commit the Worker hands the event's ID to a Cloudflare Queue and sets published_at. If that
-- hand-off fails, the row keeps published_at NULL, and the scheduled sweep (src/events/publish.ts) sends
-- it again later. The queue's consumer (src/events/consumer.ts) delivers it to the company's webhook
-- subscribers; events/poll and the list_recent_events tool read the same rows.
--
-- - seq: the event's position in ITS COMPANY's stream (1, 2, 3...), the cursor of events/poll. It is per
--   company on purpose: one shared counter would let a company guess how busy the others are from the gaps.
--   It is taken as max(seq) + 1 under a per-company advisory lock, so two orders take turns.
-- - event_id: the event's unique ID. A client that receives the same event twice ignores the copy.
-- - dedup_key: what makes an event happen only once. order.created: the order number. sales.threshold_reached:
--   the month and the target, so a target is announced once per month (this row IS the "last threshold sent"
--   state, and it lives in the same transaction as the order that crossed it).
-- - data: the small payload a client receives (IDs and totals, never emails or addresses).
-- - envelope: the tenant envelope of the request that caused it (orgId, userId, requestId).
CREATE TABLE public.events (
  org_id       text        NOT NULL,
  seq          integer     NOT NULL CHECK (seq > 0),
  event_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  dedup_key    text        NOT NULL CHECK (char_length(dedup_key) BETWEEN 1 AND 100),
  data         jsonb       NOT NULL CHECK (octet_length(data::text) <= 4000),
  envelope     jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, name, dedup_key)
);
-- events/poll reads one event type after a cursor; the sweep looks for rows never handed to the queue.
CREATE INDEX events_by_name ON public.events (org_id, name, seq);
CREATE INDEX events_unpublished ON public.events (org_id, created_at) WHERE published_at IS NULL;

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.events FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker reads events (poll, list_recent_events, the consumer), inserts them (create_order) and may
-- only ever change published_at. No DELETE, and no TRUNCATE for anyone (row-level security does not cover TRUNCATE).
GRANT SELECT ON public.events TO stockroom_reader;
GRANT INSERT, UPDATE (published_at) ON public.events TO stockroom_writer;
REVOKE TRUNCATE ON public.events FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
