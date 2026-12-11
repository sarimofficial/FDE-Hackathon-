// Writes one company's inventory into a test database, as the owner, inside one transaction with the company set:
// forced row-level security applies to the owner too, the way every script writes. Used by test/global-setup.ts
// (Node.js) for the run's standard companies and by tests that need a company of their own (Workers runtime), so it
// takes a query function rather than a driver.
//
// Stock is never stored: it is the sum of a product's movements. So each product's on_hand is reached with an
// opening shelf count 30 days ago, worked out from the movements the seed adds after it.

export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export interface SeedSupplier {
  name: string;
  email?: string;
  phone?: string;
  lead_time_days?: number;
  payment_terms?: string;
  notes?: string;
}
export interface SeedProduct {
  sku: string;
  name: string;
  category?: string;
  unit?: string;
  unit_cost: number;
  reorder_point?: number;
  reorder_qty?: number;
  supplier?: string;
  active?: boolean;
  on_hand: number;
}
export interface SeedMovement {
  sku: string;
  kind: "receipt" | "sale" | "return" | "adjustment" | "count";
  quantity: number;
  days_ago: number;
  reference?: string;
  note?: string;
}
export interface SeedPurchaseOrder {
  po_no: string;
  supplier: string;
  status: "submitted" | "approved" | "received" | "cancelled";
  lines: [sku: string, quantity: number][];
  days_ago: number;
  note?: string;
}
export interface CompanySeed {
  suppliers: SeedSupplier[];
  products: SeedProduct[];
  movements?: SeedMovement[];
  purchase_orders?: SeedPurchaseOrder[];
  settings?: { currency: string; po_approval_threshold: number };
}

export const SEED_PERSON = "seed";

export async function seedCompany(query: Query, orgId: string, seed: CompanySeed): Promise<void> {
  await query("BEGIN");
  try {
    await query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const suppliers = new Map<string, string>();
    for (const s of seed.suppliers) {
      const { rows } = await query(
        `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
         VALUES ($1, $2, $3, $4, coalesce($5, 7), coalesce($6, 'Net 30'), $7) RETURNING supplier_id`,
        [orgId, s.name, s.email ?? null, s.phone ?? null, s.lead_time_days ?? null, s.payment_terms ?? null, s.notes ?? null],
      );
      suppliers.set(s.name, rows[0]!.supplier_id as string);
    }
    const supplierOf = (name: string) => {
      const id = suppliers.get(name);
      if (!id) throw new Error(`seed for ${orgId}: no supplier ${name}`);
      return id;
    };

    const products = new Map<string, { id: string; cost: number }>();
    for (const p of seed.products) {
      const { rows } = await query(
        `INSERT INTO products (org_id, sku, name, category, unit, unit_cost, reorder_point, reorder_qty, supplier_id, active)
         VALUES ($1, $2, $3, coalesce($4, 'General'), coalesce($5, 'pcs'), $6, coalesce($7, 10), coalesce($8, 20), $9, coalesce($10, true))
         RETURNING product_id`,
        [
          orgId,
          p.sku,
          p.name,
          p.category ?? null,
          p.unit ?? null,
          p.unit_cost,
          p.reorder_point ?? null,
          p.reorder_qty ?? null,
          p.supplier ? supplierOf(p.supplier) : null,
          p.active ?? null,
        ],
      );
      products.set(p.sku, { id: rows[0]!.product_id as string, cost: p.unit_cost });
    }
    const productOf = (sku: string) => {
      const found = products.get(sku);
      if (!found) throw new Error(`seed for ${orgId}: no product ${sku}`);
      return found;
    };

    const movements = seed.movements ?? [];
    for (const p of seed.products) {
      const later = movements.filter((m) => m.sku === p.sku).reduce((sum, m) => sum + m.quantity, 0);
      const opening = p.on_hand - later;
      if (opening < 0) throw new Error(`seed for ${orgId}: ${p.sku} would start below zero`);
      if (opening > 0) {
        await query(
          `INSERT INTO stock_movements (org_id, product_id, quantity, kind, reference, created_by, created_at)
           VALUES ($1, $2, $3, 'count', 'opening count', $4, now() - interval '30 days')`,
          [orgId, productOf(p.sku).id, opening, SEED_PERSON],
        );
      }
    }
    for (const m of movements) {
      await query(
        `INSERT INTO stock_movements (org_id, product_id, quantity, kind, reference, note, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8::int))`,
        [orgId, productOf(m.sku).id, m.quantity, m.kind, m.reference ?? null, m.note ?? null, SEED_PERSON, m.days_ago],
      );
    }

    for (const po of seed.purchase_orders ?? []) {
      const approved = po.status === "approved" || po.status === "received";
      const { rows } = await query(
        `INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, note, created_by, created_at,
                                      approved_by, approved_at, received_by, received_at, cancelled_by, cancelled_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() - make_interval(days => $7::int),
                 CASE WHEN $8 THEN $6 END, CASE WHEN $8 THEN now() - make_interval(days => $7::int) END,
                 CASE WHEN $4 = 'received' THEN $6 END, CASE WHEN $4 = 'received' THEN now() - make_interval(days => greatest($7::int - 5, 0)) END,
                 CASE WHEN $4 = 'cancelled' THEN $6 END, CASE WHEN $4 = 'cancelled' THEN now() END)
         RETURNING po_id`,
        [orgId, po.po_no, supplierOf(po.supplier), po.status, po.note ?? null, SEED_PERSON, po.days_ago, approved],
      );
      const poId = rows[0]!.po_id as string;
      let lineNo = 0;
      for (const [sku, quantity] of po.lines) {
        lineNo += 1;
        const product = productOf(sku);
        await query(
          "INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)",
          [orgId, poId, lineNo, product.id, quantity, product.cost],
        );
      }
    }

    if (seed.settings) {
      await query("INSERT INTO company_settings (org_id, currency, po_approval_threshold, updated_by) VALUES ($1, $2, $3, $4)", [
        orgId,
        seed.settings.currency,
        seed.settings.po_approval_threshold,
        SEED_PERSON,
      ]);
    }
    await query("COMMIT");
  } catch (error) {
    await query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
