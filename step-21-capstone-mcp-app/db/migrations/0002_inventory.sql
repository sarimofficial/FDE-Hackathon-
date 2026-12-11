-- Stockroom Inventory, migration 2: suppliers, products, stock movements and purchase orders, in third normal form.
--
-- - Every table starts its primary key with org_id, and every foreign key includes org_id, so a row can only ever
--   point at a row of the same company.
-- - Stock on hand is not stored: it is the sum of a product's stock movements. A stored count could drift from the
--   movements that explain it (an update anomaly); the sum cannot.
-- - purchase_order_lines.unit_cost is a deliberate copy of the product's cost when the order was made, so changing a
--   product's cost later does not rewrite an order already sent to a supplier.
-- - Row-level security is forced on every table (below): a query sees and writes only the company set for its
--   transaction with set_config('app.tenant_id', ...) by src/tenant.ts.

CREATE TABLE public.suppliers (
  org_id         text        NOT NULL,
  supplier_id    uuid        NOT NULL DEFAULT gen_random_uuid(),
  name           text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  email          text        CHECK (email IS NULL OR (char_length(email) <= 200 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  phone          text        CHECK (phone IS NULL OR char_length(phone) <= 40),
  lead_time_days smallint    NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 180),
  payment_terms  text        NOT NULL DEFAULT 'Net 30' CHECK (char_length(payment_terms) BETWEEN 1 AND 200),
  -- Typed by people (and sometimes copied from a supplier's email), so the tools treat it as untrusted data.
  notes          text        CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_name_per_company ON public.suppliers (org_id, lower(name));

CREATE TABLE public.products (
  org_id        text          NOT NULL,
  product_id    uuid          NOT NULL DEFAULT gen_random_uuid(),
  sku           text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{0,31}$'),
  name          text          NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  category      text          NOT NULL DEFAULT 'General' CHECK (char_length(category) BETWEEN 1 AND 60),
  unit          text          NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'box', 'pack', 'kg', 'litre', 'bag', 'carton')),
  unit_cost     numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point integer       NOT NULL DEFAULT 10 CHECK (reorder_point >= 0),
  reorder_qty   integer       NOT NULL DEFAULT 20 CHECK (reorder_qty > 0),
  supplier_id   uuid,
  active        boolean       NOT NULL DEFAULT true,
  created_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id)
);

CREATE TABLE public.stock_movements (
  org_id      text        NOT NULL,
  movement_id bigint      GENERATED ALWAYS AS IDENTITY,
  product_id  uuid        NOT NULL,
  -- Signed: a receipt or a return adds stock, a sale takes it away; an adjustment or a count can go either way.
  quantity    integer     NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -1000000 AND 1000000),
  kind        text        NOT NULL CHECK (kind IN ('receipt', 'sale', 'return', 'adjustment', 'count')),
  reference   text        CHECK (reference IS NULL OR char_length(reference) <= 60),
  note        text        CHECK (note IS NULL OR char_length(note) <= 500),
  created_by  text        NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 100),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id),
  -- The sign must match the kind, so a "sale" can never add stock by mistake.
  CHECK ((kind IN ('receipt', 'return') AND quantity > 0) OR (kind = 'sale' AND quantity < 0) OR kind IN ('adjustment', 'count'))
);
CREATE INDEX stock_movements_by_product ON public.stock_movements (org_id, product_id, created_at DESC);

CREATE TABLE public.purchase_orders (
  org_id       text        NOT NULL,
  po_id        uuid        NOT NULL DEFAULT gen_random_uuid(),
  po_no        text        NOT NULL CHECK (po_no ~ '^PO-[0-9]{4,6}$'),
  supplier_id  uuid        NOT NULL,
  status       text        NOT NULL CHECK (status IN ('submitted', 'approved', 'received', 'cancelled')),
  note         text        CHECK (note IS NULL OR char_length(note) <= 500),
  created_by   text        NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 100),
  created_at   timestamptz NOT NULL DEFAULT now(),
  approved_by  text,
  approved_at  timestamptz,
  received_by  text,
  received_at  timestamptz,
  cancelled_by text,
  cancelled_at timestamptz,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_no),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id),
  -- Each state carries who moved it there and when, and nothing else does.
  CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
  CHECK ((received_at IS NULL) = (received_by IS NULL)),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL)),
  CHECK (status <> 'received' OR (approved_at IS NOT NULL AND received_at IS NOT NULL)),
  CHECK (status <> 'cancelled' OR cancelled_at IS NOT NULL)
);
CREATE INDEX purchase_orders_by_status ON public.purchase_orders (org_id, status, created_at DESC);

CREATE TABLE public.purchase_order_lines (
  org_id     text           NOT NULL,
  po_id      uuid           NOT NULL,
  line_no    smallint       NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id uuid           NOT NULL,
  quantity   integer        NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost  numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.suppliers', 'public.products', 'public.stock_movements', 'public.purchase_orders', 'public.purchase_order_lines'] LOOP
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

-- Least privilege: read everything; add rows; change only the columns a tool changes. No DELETE anywhere (a
-- cancelled order or a wrong movement is corrected by a new row, so the history stays), and no TRUNCATE.
GRANT SELECT ON public.suppliers, public.products, public.stock_movements, public.purchase_orders, public.purchase_order_lines
  TO stockroom_reader;
GRANT INSERT ON public.suppliers, public.products, public.stock_movements, public.purchase_orders, public.purchase_order_lines
  TO stockroom_writer;
GRANT UPDATE (unit_cost, reorder_point, reorder_qty, supplier_id, active) ON public.products TO stockroom_writer;
GRANT UPDATE (status, approved_by, approved_at, received_by, received_at, cancelled_by, cancelled_at) ON public.purchase_orders
  TO stockroom_writer;
REVOKE DELETE, TRUNCATE ON public.suppliers, public.products, public.stock_movements, public.purchase_orders, public.purchase_order_lines
  FROM PUBLIC, stockroom_reader, stockroom_writer, stockroom_app, CURRENT_USER;
