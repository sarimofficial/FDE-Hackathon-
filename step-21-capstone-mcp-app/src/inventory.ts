import type { Client } from "pg";
import type { TenantContext } from "./tenancy/context";

// Stockroom Inventory's business logic: stock levels, stock movements, suppliers and purchase orders.
//
// Every query is fixed SQL with $-parameters (the model never sends SQL), $1 is always the caller's company, and
// every join matches org_id. These functions run only inside forTenant (src/tenant.ts), which sets the company for
// the transaction, so row-level security checks every row as well: a bug that forgot "WHERE org_id = $1" would
// still see only the caller's company (test/data-matrix.test.ts proves the queries do not depend on that alone).

export type Cell = string | number | boolean | null;

// A mistake in the caller's input (an unknown SKU, too little stock, an order in the wrong state). The message is
// written for the person and says what to do; nothing was changed when it is thrown.
export class InventoryInputError extends Error {
  override name = "InventoryInputError";
}

export const STOCK_STATUSES = ["ok", "low", "out"] as const;
export type StockStatus = (typeof STOCK_STATUSES)[number];
export const MOVEMENT_KINDS = ["receipt", "sale", "return", "adjustment"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];
export const UNITS = ["pcs", "box", "pack", "kg", "litre", "bag", "carton"] as const;
export const PO_STATUSES = ["submitted", "approved", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
export const MAX_LIST = 200;
export const MAX_PO_LINES = 50;

// ---------- Stock levels ----------

// On hand = the sum of the product's movements. "low" is at or below the reorder point, "out" is zero or less.
const ON_HAND = `
  SELECT m.product_id, sum(m.quantity)::int AS on_hand
  FROM public.stock_movements m WHERE m.org_id = $1 GROUP BY m.product_id`;

export const STOCK_SQL = `
  WITH levels AS (${ON_HAND})
  SELECT p.sku, p.name, p.category, p.unit, coalesce(l.on_hand, 0) AS on_hand, p.reorder_point, p.reorder_qty,
         p.unit_cost::float8 AS unit_cost, round(greatest(coalesce(l.on_hand, 0), 0) * p.unit_cost, 2)::float8 AS stock_value,
         CASE WHEN coalesce(l.on_hand, 0) <= 0 THEN 'out' WHEN coalesce(l.on_hand, 0) <= p.reorder_point THEN 'low' ELSE 'ok' END AS status,
         s.name AS supplier
  FROM public.products p
  LEFT JOIN levels l ON l.product_id = p.product_id
  LEFT JOIN public.suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
  WHERE p.org_id = $1 AND p.active
    AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
    AND ($3::text IS NULL OR lower(p.category) = lower($3))
    AND ($4::text IS NULL OR CASE WHEN coalesce(l.on_hand, 0) <= 0 THEN 'out' WHEN coalesce(l.on_hand, 0) <= p.reorder_point THEN 'low' ELSE 'ok' END = $4
         OR ($4 = 'low' AND coalesce(l.on_hand, 0) <= 0))
  ORDER BY CASE WHEN coalesce(l.on_hand, 0) <= 0 THEN 0 WHEN coalesce(l.on_hand, 0) <= p.reorder_point THEN 1 ELSE 2 END, p.name
  LIMIT $5`;

export interface StockRow {
  sku: string;
  name: string;
  category: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  status: StockStatus;
  supplier: string | null;
}

export interface StockFilter {
  search?: string;
  category?: string;
  // "low" also includes the products that are out of stock: both need reordering.
  status?: StockStatus;
  limit?: number;
}

export async function listStock(pg: Client, orgId: string, filter: StockFilter = {}): Promise<StockRow[]> {
  const { rows } = await pg.query<StockRow>(STOCK_SQL, [
    orgId,
    filter.search ?? null,
    filter.category ?? null,
    filter.status ?? null,
    Math.min(filter.limit ?? 50, MAX_LIST),
  ]);
  return rows;
}

// ---------- Suppliers ----------

export const SUPPLIERS_SQL = `
  SELECT s.name, s.email, s.phone, s.lead_time_days::int AS lead_time_days, s.payment_terms, s.notes,
         (SELECT count(*)::int FROM public.products p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id AND p.active) AS products
  FROM public.suppliers s WHERE s.org_id = $1 ORDER BY s.name LIMIT $2`;

export interface SupplierRow {
  name: string;
  email: string | null;
  phone: string | null;
  lead_time_days: number;
  payment_terms: string;
  notes: string | null;
  products: number;
}

export async function listSuppliers(pg: Client, orgId: string): Promise<SupplierRow[]> {
  return (await pg.query<SupplierRow>(SUPPLIERS_SQL, [orgId, MAX_LIST])).rows;
}

export const FIND_SUPPLIER_SQL = "SELECT supplier_id, name FROM public.suppliers WHERE org_id = $1 AND lower(name) = lower($2)";

async function supplierId(pg: Client, orgId: string, name: string): Promise<{ supplier_id: string; name: string }> {
  const row = (await pg.query<{ supplier_id: string; name: string }>(FIND_SUPPLIER_SQL, [orgId, name.trim()])).rows[0];
  if (!row) throw new InventoryInputError(`No supplier named "${name}" in your company. Use list_suppliers to see the names, or add_supplier to add one.`);
  return row;
}

export interface NewSupplier {
  name: string;
  email?: string;
  phone?: string;
  lead_time_days?: number;
  payment_terms?: string;
  notes?: string;
}

export const ADD_SUPPLIER_SQL = `
  INSERT INTO public.suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
  VALUES ($1, $2, $3, $4, coalesce($5::smallint, 7), coalesce($6::text, 'Net 30'), $7)
  ON CONFLICT (org_id, lower(name)) DO NOTHING
  RETURNING name`;

export async function addSupplier(pg: Client, orgId: string, s: NewSupplier): Promise<void> {
  const { rows } = await pg.query(ADD_SUPPLIER_SQL, [
    orgId,
    s.name.trim(),
    s.email ?? null,
    s.phone ?? null,
    s.lead_time_days ?? null,
    s.payment_terms ?? null,
    s.notes ?? null,
  ]);
  if (rows.length === 0) throw new InventoryInputError(`A supplier named "${s.name}" already exists in your company. Nothing was added.`);
}

// ---------- Products ----------

export const FIND_PRODUCT_SQL = `
  WITH levels AS (${ON_HAND})
  SELECT p.product_id, p.sku, p.name, p.unit, p.unit_cost::float8 AS unit_cost, p.active, coalesce(l.on_hand, 0) AS on_hand
  FROM public.products p LEFT JOIN levels l ON l.product_id = p.product_id
  WHERE p.org_id = $1 AND p.sku = upper($2)`;

interface ProductRef {
  product_id: string;
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
  active: boolean;
  on_hand: number;
}

async function product(pg: Client, orgId: string, sku: string): Promise<ProductRef> {
  const row = (await pg.query<ProductRef>(FIND_PRODUCT_SQL, [orgId, sku.trim()])).rows[0];
  if (!row) throw new InventoryInputError(`No product with SKU "${sku}" in your company. Use show_stock to find the SKU.`);
  return row;
}

export interface NewProduct {
  sku: string;
  name: string;
  category?: string;
  unit?: (typeof UNITS)[number];
  unit_cost: number;
  reorder_point?: number;
  reorder_qty?: number;
  supplier?: string;
  opening_stock?: number;
}

export const ADD_PRODUCT_SQL = `
  INSERT INTO public.products (org_id, sku, name, category, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
  VALUES ($1, upper($2), $3, coalesce($4::text, 'General'), coalesce($5::text, 'pcs'), $6, coalesce($7::int, 10), coalesce($8::int, 20), $9)
  ON CONFLICT (org_id, sku) DO NOTHING
  RETURNING product_id`;

export const ADD_MOVEMENT_SQL = `
  INSERT INTO public.stock_movements (org_id, product_id, quantity, kind, reference, note, created_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;

export async function addProduct(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, p: NewProduct): Promise<void> {
  const supplier = p.supplier ? (await supplierId(pg, ctx.orgId, p.supplier)).supplier_id : null;
  const { rows } = await pg.query<{ product_id: string }>(ADD_PRODUCT_SQL, [
    ctx.orgId,
    p.sku.trim(),
    p.name.trim(),
    p.category ?? null,
    p.unit ?? null,
    p.unit_cost,
    p.reorder_point ?? null,
    p.reorder_qty ?? null,
    supplier,
  ]);
  if (rows.length === 0) throw new InventoryInputError(`A product with SKU "${p.sku.toUpperCase()}" already exists in your company. Nothing was added.`);
  if (p.opening_stock && p.opening_stock > 0) {
    await pg.query(ADD_MOVEMENT_SQL, [ctx.orgId, rows[0]!.product_id, p.opening_stock, "count", "opening", "Opening stock", ctx.userId]);
  }
}

export interface ProductChange {
  unit_cost?: number;
  reorder_point?: number;
  reorder_qty?: number;
  supplier?: string;
  active?: boolean;
}

export const UPDATE_PRODUCT_SQL = `
  UPDATE public.products SET
    unit_cost = coalesce($3::numeric, unit_cost),
    reorder_point = coalesce($4::int, reorder_point),
    reorder_qty = coalesce($5::int, reorder_qty),
    supplier_id = CASE WHEN $6::boolean THEN $7::uuid ELSE supplier_id END,
    active = coalesce($8::boolean, active)
  WHERE org_id = $1 AND sku = upper($2)`;

export async function updateProduct(pg: Client, orgId: string, sku: string, change: ProductChange): Promise<void> {
  const found = await product(pg, orgId, sku);
  const supplier = change.supplier === undefined ? null : (await supplierId(pg, orgId, change.supplier)).supplier_id;
  await pg.query(UPDATE_PRODUCT_SQL, [
    orgId,
    found.sku,
    change.unit_cost ?? null,
    change.reorder_point ?? null,
    change.reorder_qty ?? null,
    change.supplier !== undefined,
    supplier,
    change.active ?? null,
  ]);
}

// ---------- Stock movements ----------

// One change of stock at a time per product: two people selling the last box at once take turns, so the second one
// sees the first one's sale and is refused instead of taking the stock below zero.
export const PRODUCT_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('stock:' || $1 || ':' || $2, 0))";

export interface Movement {
  sku: string;
  kind: MovementKind;
  // Always positive from the person: the kind says which way it goes (an adjustment takes the sign given).
  quantity: number;
  note?: string;
  reference?: string;
}

export interface MovementResult {
  sku: string;
  name: string;
  unit: string;
  change: number;
  on_hand: number;
}

export async function recordMovement(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, m: Movement): Promise<MovementResult> {
  const before = await product(pg, ctx.orgId, m.sku);
  await pg.query(PRODUCT_LOCK_SQL, [ctx.orgId, before.product_id]);
  const current = await product(pg, ctx.orgId, m.sku); // read again under the lock
  if (!current.active) throw new InventoryInputError(`${current.sku} (${current.name}) is no longer active, so its stock cannot change. A manager can reactivate it with update_product.`);
  const change = m.kind === "sale" ? -Math.abs(m.quantity) : m.kind === "adjustment" ? m.quantity : Math.abs(m.quantity);
  if (change === 0) throw new InventoryInputError("The quantity must not be zero.");
  if (current.on_hand + change < 0) {
    throw new InventoryInputError(
      `Only ${current.on_hand} ${current.unit} of ${current.sku} (${current.name}) are in stock, so ${Math.abs(change)} cannot be taken out. Nothing was changed. If the shelf count is different, record a stock count first.`,
    );
  }
  await pg.query(ADD_MOVEMENT_SQL, [ctx.orgId, current.product_id, change, m.kind, m.reference ?? null, m.note ?? null, ctx.userId]);
  return { sku: current.sku, name: current.name, unit: current.unit, change, on_hand: current.on_hand + change };
}

// A shelf count: records the difference between what was counted and what the movements say, as one "count" movement.
export async function recordCount(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, sku: string, counted: number, note?: string): Promise<MovementResult> {
  const before = await product(pg, ctx.orgId, sku);
  await pg.query(PRODUCT_LOCK_SQL, [ctx.orgId, before.product_id]);
  const current = await product(pg, ctx.orgId, sku);
  const change = counted - current.on_hand;
  if (change !== 0) await pg.query(ADD_MOVEMENT_SQL, [ctx.orgId, current.product_id, change, "count", null, note ?? null, ctx.userId]);
  return { sku: current.sku, name: current.name, unit: current.unit, change, on_hand: counted };
}

export const MOVEMENTS_SQL = `
  SELECT m.movement_id::int AS id, to_char(m.created_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS at,
         p.sku, p.name, m.kind, m.quantity, m.reference, m.note
  FROM public.stock_movements m
  JOIN public.products p ON p.org_id = m.org_id AND p.product_id = m.product_id
  WHERE m.org_id = $1 AND ($2::text IS NULL OR p.sku = upper($2))
  ORDER BY m.created_at DESC, m.movement_id DESC
  LIMIT $3`;

export interface MovementRow {
  id: number;
  at: string;
  sku: string;
  name: string;
  kind: string;
  quantity: number;
  reference: string | null;
  note: string | null;
}

export async function listMovements(pg: Client, orgId: string, sku: string | undefined, limit: number): Promise<MovementRow[]> {
  // An unknown SKU is a mistake to tell the model about, not an empty history.
  if (sku) await product(pg, orgId, sku);
  return (await pg.query<MovementRow>(MOVEMENTS_SQL, [orgId, sku ?? null, Math.min(limit, MAX_LIST)])).rows;
}

// ---------- The reorder form ----------

// What to reorder: active products whose stock on hand PLUS what is already on order (submitted or approved purchase
// orders not yet received) is at or below the reorder point. Counting what is on order is what stops the form from
// suggesting the same order twice while the first one is on its way.
export const REORDER_SQL = `
  WITH levels AS (${ON_HAND}),
  ordered AS (
    SELECT l.product_id, sum(l.quantity)::int AS on_order
    FROM public.purchase_order_lines l
    JOIN public.purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
    WHERE l.org_id = $1 AND o.status IN ('submitted', 'approved')
    GROUP BY l.product_id
  )
  SELECT p.sku, p.name, p.unit, coalesce(l.on_hand, 0) AS on_hand, coalesce(o.on_order, 0) AS on_order, p.reorder_point,
         p.unit_cost::float8 AS unit_cost,
         (p.reorder_qty + greatest(p.reorder_point - coalesce(l.on_hand, 0) - coalesce(o.on_order, 0), 0))::int AS suggested_qty,
         s.name AS supplier
  FROM public.products p
  LEFT JOIN levels l ON l.product_id = p.product_id
  LEFT JOIN ordered o ON o.product_id = p.product_id
  LEFT JOIN public.suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
  WHERE p.org_id = $1 AND p.active AND coalesce(l.on_hand, 0) + coalesce(o.on_order, 0) <= p.reorder_point
  ORDER BY s.name NULLS LAST, coalesce(l.on_hand, 0) - p.reorder_point, p.name
  LIMIT $2`;

export const FORM_PRODUCTS_SQL = `
  SELECT p.sku, p.name, p.unit, p.unit_cost::float8 AS unit_cost, s.name AS supplier
  FROM public.products p LEFT JOIN public.suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
  WHERE p.org_id = $1 AND p.active ORDER BY p.name LIMIT $2`;

export const FORM_SUPPLIERS_SQL = "SELECT name, lead_time_days::int AS lead_time_days FROM public.suppliers WHERE org_id = $1 ORDER BY name LIMIT $2";

export interface ReorderRow {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  on_order: number;
  reorder_point: number;
  unit_cost: number;
  suggested_qty: number;
  supplier: string | null;
}

export interface ReorderForm {
  suggestions: ReorderRow[];
  products: { sku: string; name: string; unit: string; unit_cost: number; supplier: string | null }[];
  suppliers: { name: string; lead_time_days: number }[];
}

export async function reorderForm(pg: Client, orgId: string): Promise<ReorderForm> {
  const suggestions = (await pg.query<ReorderRow>(REORDER_SQL, [orgId, MAX_LIST])).rows;
  const products = (await pg.query<ReorderForm["products"][number]>(FORM_PRODUCTS_SQL, [orgId, MAX_LIST])).rows;
  const suppliers = (await pg.query<ReorderForm["suppliers"][number]>(FORM_SUPPLIERS_SQL, [orgId, MAX_LIST])).rows;
  return { suggestions, products, suppliers };
}

// ---------- Purchase orders ----------

// One new order number at a time per company, so two orders made at once never get the same PO number.
export const PO_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('po:' || $1, 0))";
export const NEXT_PO_SQL = "SELECT coalesce(max(substring(po_no FROM 4)::int), 0) + 1 AS next FROM public.purchase_orders WHERE org_id = $1";
export const ADD_PO_SQL = `
  INSERT INTO public.purchase_orders (org_id, po_no, supplier_id, status, note, created_by, approved_by, approved_at)
  VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4 = 'approved' THEN $6 END, CASE WHEN $4 = 'approved' THEN now() END)
  RETURNING po_id`;
export const ADD_PO_LINE_SQL =
  "INSERT INTO public.purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)";

export interface PoLineInput {
  sku: string;
  quantity: number;
}

export interface NewPurchaseOrder {
  supplier: string;
  lines: PoLineInput[];
  note?: string;
}

export async function createPurchaseOrder(
  pg: Client,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  order: NewPurchaseOrder,
  approvalThreshold: number,
): Promise<PurchaseOrder> {
  const supplier = await supplierId(pg, ctx.orgId, order.supplier);
  const seen = new Set<string>();
  const lines: { product: ProductRef; quantity: number }[] = [];
  for (const line of order.lines) {
    const found = await product(pg, ctx.orgId, line.sku);
    if (!found.active) throw new InventoryInputError(`${found.sku} (${found.name}) is no longer active, so it cannot be ordered.`);
    if (seen.has(found.sku)) throw new InventoryInputError(`${found.sku} appears twice. Put it on one line with the total quantity.`);
    seen.add(found.sku);
    lines.push({ product: found, quantity: line.quantity });
  }
  const total = lines.reduce((sum, l) => sum + l.quantity * l.product.unit_cost, 0);
  // Below the company's approval threshold an order is approved as it is made; at or above it, a manager approves it.
  const status: PoStatus = total < approvalThreshold ? "approved" : "submitted";
  await pg.query(PO_LOCK_SQL, [ctx.orgId]);
  const next = (await pg.query<{ next: number }>(NEXT_PO_SQL, [ctx.orgId])).rows[0]!.next;
  const poNo = `PO-${String(next).padStart(4, "0")}`;
  const poId = (await pg.query<{ po_id: string }>(ADD_PO_SQL, [ctx.orgId, poNo, supplier.supplier_id, status, order.note ?? null, ctx.userId])).rows[0]!.po_id;
  let lineNo = 0;
  for (const l of lines) {
    lineNo += 1;
    await pg.query(ADD_PO_LINE_SQL, [ctx.orgId, poId, lineNo, l.product.product_id, l.quantity, l.product.unit_cost]);
  }
  return (await getPurchaseOrder(pg, ctx.orgId, poNo))!;
}

export const PO_SQL = `
  SELECT o.po_no, o.status, s.name AS supplier, s.email AS supplier_email, s.lead_time_days::int AS lead_time_days,
         s.payment_terms, o.note,
         to_char(o.created_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS created_at, o.created_by,
         to_char(o.approved_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS approved_at, o.approved_by,
         to_char(o.received_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS received_at,
         to_char(o.cancelled_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS cancelled_at,
         to_char((coalesce(o.approved_at, o.created_at) + make_interval(days => s.lead_time_days)) AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS expected_by
  FROM public.purchase_orders o
  JOIN public.suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
  WHERE o.org_id = $1 AND o.po_no = upper($2)`;

export const PO_LINES_SQL = `
  SELECT l.line_no::int AS line_no, p.sku, p.name, p.unit, l.quantity, l.unit_cost::float8 AS unit_cost,
         round(l.quantity * l.unit_cost, 2)::float8 AS line_total
  FROM public.purchase_order_lines l
  JOIN public.purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
  JOIN public.products p ON p.org_id = l.org_id AND p.product_id = l.product_id
  WHERE l.org_id = $1 AND o.po_no = upper($2)
  ORDER BY l.line_no`;

export interface PoLine {
  line_no: number;
  sku: string;
  name: string;
  unit: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

export interface PurchaseOrder {
  po_no: string;
  status: PoStatus;
  supplier: string;
  supplier_email: string | null;
  lead_time_days: number;
  payment_terms: string;
  note: string | null;
  created_at: string;
  created_by: string;
  approved_at: string | null;
  approved_by: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  expected_by: string | null;
  lines: PoLine[];
  total: number;
}

export async function getPurchaseOrder(pg: Client, orgId: string, poNo: string): Promise<PurchaseOrder | null> {
  const head = (await pg.query<Omit<PurchaseOrder, "lines" | "total">>(PO_SQL, [orgId, poNo.trim()])).rows[0];
  if (!head) return null;
  const lines = (await pg.query<PoLine>(PO_LINES_SQL, [orgId, poNo.trim()])).rows;
  const total = Math.round(lines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
  return { ...head, lines, total };
}

export const LIST_POS_SQL = `
  SELECT o.po_no, o.status, s.name AS supplier, to_char(o.created_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD') AS created,
         count(l.*)::int AS lines, coalesce(round(sum(l.quantity * l.unit_cost), 2), 0)::float8 AS total
  FROM public.purchase_orders o
  JOIN public.suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
  LEFT JOIN public.purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
  WHERE o.org_id = $1 AND ($2::text IS NULL OR o.status = $2)
  GROUP BY o.po_id, o.po_no, o.status, s.name, o.created_at
  ORDER BY o.created_at DESC
  LIMIT $3`;

export interface PoSummary {
  po_no: string;
  status: PoStatus;
  supplier: string;
  created: string;
  lines: number;
  total: number;
}

export async function listPurchaseOrders(pg: Client, orgId: string, status: PoStatus | undefined, limit: number): Promise<PoSummary[]> {
  return (await pg.query<PoSummary>(LIST_POS_SQL, [orgId, status ?? null, Math.min(limit, MAX_LIST)])).rows;
}

// Moving an order to its next state. The UPDATE names the state it expects, so two people acting on the same order
// at once cannot both succeed: the second one finds the order already moved and is told so.
export const APPROVE_PO_SQL = `
  UPDATE public.purchase_orders SET status = 'approved', approved_by = $3, approved_at = now()
  WHERE org_id = $1 AND po_no = upper($2) AND status = 'submitted' RETURNING po_id`;
export const RECEIVE_PO_SQL = `
  UPDATE public.purchase_orders SET status = 'received', received_by = $3, received_at = now()
  WHERE org_id = $1 AND po_no = upper($2) AND status = 'approved' RETURNING po_id`;
export const CANCEL_PO_SQL = `
  UPDATE public.purchase_orders SET status = 'cancelled', cancelled_by = $3, cancelled_at = now()
  WHERE org_id = $1 AND po_no = upper($2) AND status IN ('submitted', 'approved') RETURNING po_id`;
export const RECEIPT_MOVEMENTS_SQL = `
  INSERT INTO public.stock_movements (org_id, product_id, quantity, kind, reference, note, created_by)
  SELECT l.org_id, l.product_id, l.quantity, 'receipt', $3, 'Received with ' || $3, $4
  FROM public.purchase_order_lines l WHERE l.org_id = $1 AND l.po_id = $2`;

const NEXT_STEP: Record<PoStatus, string> = {
  submitted: "It is waiting for a manager's approval (approve_purchase_order).",
  approved: "It is approved; record the delivery with receive_purchase_order when it arrives.",
  received: "It was already received, and its stock is already counted.",
  cancelled: "It was cancelled.",
};

async function existing(pg: Client, orgId: string, poNo: string): Promise<PurchaseOrder> {
  const found = await getPurchaseOrder(pg, orgId, poNo);
  if (!found) throw new InventoryInputError(`No purchase order ${poNo.toUpperCase()} in your company. Use list_purchase_orders to see them.`);
  return found;
}

export async function approvePurchaseOrder(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, poNo: string): Promise<PurchaseOrder> {
  const before = await existing(pg, ctx.orgId, poNo);
  const { rows } = await pg.query(APPROVE_PO_SQL, [ctx.orgId, before.po_no, ctx.userId]);
  if (rows.length === 0) throw new InventoryInputError(`${before.po_no} cannot be approved now: its status is ${before.status}. ${NEXT_STEP[before.status]}`);
  return (await getPurchaseOrder(pg, ctx.orgId, before.po_no))!;
}

export async function receivePurchaseOrder(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, poNo: string): Promise<PurchaseOrder> {
  const before = await existing(pg, ctx.orgId, poNo);
  const { rows } = await pg.query<{ po_id: string }>(RECEIVE_PO_SQL, [ctx.orgId, before.po_no, ctx.userId]);
  if (rows.length === 0) throw new InventoryInputError(`${before.po_no} cannot be received now: its status is ${before.status}. ${NEXT_STEP[before.status]}`);
  await pg.query(RECEIPT_MOVEMENTS_SQL, [ctx.orgId, rows[0]!.po_id, before.po_no, ctx.userId]);
  return (await getPurchaseOrder(pg, ctx.orgId, before.po_no))!;
}

export async function cancelPurchaseOrder(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, poNo: string): Promise<PurchaseOrder> {
  const before = await existing(pg, ctx.orgId, poNo);
  const { rows } = await pg.query(CANCEL_PO_SQL, [ctx.orgId, before.po_no, ctx.userId]);
  if (rows.length === 0) throw new InventoryInputError(`${before.po_no} cannot be cancelled: its status is ${before.status}. ${NEXT_STEP[before.status]}`);
  return (await getPurchaseOrder(pg, ctx.orgId, before.po_no))!;
}

export function nextStepFor(status: PoStatus): string {
  return NEXT_STEP[status];
}

// ---------- The KPI dashboard ----------

export const KPIS_SQL = `
  WITH levels AS (${ON_HAND}),
  stock AS (
    SELECT p.product_id, coalesce(l.on_hand, 0) AS on_hand, p.reorder_point, p.unit_cost
    FROM public.products p LEFT JOIN levels l ON l.product_id = p.product_id
    WHERE p.org_id = $1 AND p.active
  )
  SELECT
    (SELECT count(*)::int FROM stock) AS products,
    (SELECT coalesce(round(sum(greatest(on_hand, 0) * unit_cost), 2), 0)::float8 FROM stock) AS stock_value,
    (SELECT count(*)::int FROM stock WHERE on_hand > 0 AND on_hand <= reorder_point) AS low,
    (SELECT count(*)::int FROM stock WHERE on_hand <= 0) AS out_of_stock,
    (SELECT count(*)::int FROM public.purchase_orders WHERE org_id = $1 AND status IN ('submitted', 'approved')) AS open_pos,
    (SELECT coalesce(round(sum(l.quantity * l.unit_cost), 2), 0)::float8
       FROM public.purchase_orders o JOIN public.purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
       WHERE o.org_id = $1 AND o.status IN ('submitted', 'approved')) AS open_po_value,
    (SELECT count(*)::int FROM public.purchase_orders WHERE org_id = $1 AND status = 'submitted') AS awaiting_approval`;

// Units sold and received per day over the last N days (Pakistan time), for the trend panel.
export const DAILY_SQL = `
  SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
         coalesce(sum(-m.quantity) FILTER (WHERE m.kind = 'sale'), 0)::int AS sold,
         coalesce(sum(m.quantity) FILTER (WHERE m.kind = 'receipt'), 0)::int AS received
  FROM generate_series((now() AT TIME ZONE 'Asia/Karachi')::date - ($2::int - 1), (now() AT TIME ZONE 'Asia/Karachi')::date, interval '1 day') AS d
  LEFT JOIN public.stock_movements m
    ON m.org_id = $1 AND (m.created_at AT TIME ZONE 'Asia/Karachi')::date = d::date
  GROUP BY d ORDER BY d`;

export const TOP_SELLERS_SQL = `
  SELECT p.sku, p.name, sum(-m.quantity)::int AS sold
  FROM public.stock_movements m JOIN public.products p ON p.org_id = m.org_id AND p.product_id = m.product_id
  WHERE m.org_id = $1 AND m.kind = 'sale' AND m.created_at >= now() - make_interval(days => $2::int)
  GROUP BY p.sku, p.name ORDER BY sold DESC, p.name LIMIT 5`;

export interface Dashboard {
  kpis: {
    products: number;
    stock_value: number;
    low: number;
    out_of_stock: number;
    open_pos: number;
    open_po_value: number;
    awaiting_approval: number;
  };
  days: number;
  daily: { day: string; sold: number; received: number }[];
  top_sellers: { sku: string; name: string; sold: number }[];
  reorder: StockRow[];
}

export async function dashboard(pg: Client, orgId: string, days: number): Promise<Dashboard> {
  const kpis = (await pg.query<Dashboard["kpis"]>(KPIS_SQL, [orgId])).rows[0]!;
  const daily = (await pg.query<Dashboard["daily"][number]>(DAILY_SQL, [orgId, days])).rows;
  const top_sellers = (await pg.query<Dashboard["top_sellers"][number]>(TOP_SELLERS_SQL, [orgId, days])).rows;
  const reorder = await listStock(pg, orgId, { status: "low", limit: 8 });
  return { kpis, days, daily, top_sellers, reorder };
}
