// Stockroom Inventory's tools, called the way a client calls them (tools/call through createMcpHandler and
// createServer), against the run's own Postgres database (test/global-setup.ts) as stockroom_app, under row-level
// security. The demo company is only read here; everything that writes uses the writer company or a company made
// for one test, so the demo company's numbers stay what test/fixtures.ts says.
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import { DATA_NOTICE } from "../src/untrusted";
import { confirmedCall } from "./context";
import { DEMO, DEMO_COMPANY, DEMO_COUNTS, INJECTION, WRITER_COMPANY } from "./fixtures";
import { as, asOwner, callerOf, freshCompany, textOf } from "./mcp";
import type { CompanySeed } from "./seed";

type StockRow = { sku: string; name: string; on_hand: number; status: "ok" | "low" | "out"; stock_value: number; supplier: string | null };
type Po = { po_no: string; status: string; supplier: string; total: number; lines: { sku: string; quantity: number; unit_cost: number }[]; approved_at: string | null };
type Card = { purchase_order: Po; currency: string; can_approve: boolean; next_step: string };

const demoStaff = as(callerOf(DEMO_COMPANY, "member"));
const demoManager = as(callerOf(DEMO_COMPANY, "admin"));

const SMALL_SHOP: CompanySeed = {
  suppliers: [{ name: "Corner Wholesale", lead_time_days: 2 }],
  products: [
    { sku: "PEN-BLUE", name: "Blue pen", unit: "box", unit_cost: 300, reorder_point: 4, reorder_qty: 10, supplier: "Corner Wholesale", on_hand: 9 },
    { sku: "PAD-A4", name: "A4 pad", unit: "pack", unit_cost: 650, reorder_point: 5, reorder_qty: 20, supplier: "Corner Wholesale", on_hand: 3 },
  ],
};

const stockOf = async (client: ReturnType<typeof as>, sku: string) =>
  (await client.ok<{ rows: StockRow[] }>("show_stock", { search: sku })).rows.find((row) => row.sku === sku);

describe("the tool list", () => {
  it("lists every Stockroom Inventory tool, each with a title, a description and annotations", async () => {
    const { result } = await demoStaff.rpc<{ tools: { name: string; title?: string; description?: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }[] }>(
      "tools/list",
      {},
    );
    const names = result!.tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "add_product",
        "add_supplier",
        "approve_purchase_order",
        "cancel_purchase_order",
        "create_purchase_order",
        "get_company_settings",
        "get_my_plan",
        "get_purchase_order",
        "invite_member",
        "list_company_members",
        "list_my_companies",
        "list_purchase_orders",
        "list_stock_movements",
        "list_suppliers",
        "open_reorder_form",
        "receive_purchase_order",
        "record_stock_count",
        "record_stock_movement",
        "remove_member",
        "show_inventory_dashboard",
        "show_stock",
        "update_company_settings",
        "update_product",
        "upgrade_plan",
      ].sort(),
    );
    for (const t of result!.tools) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.description!.length, t.name).toBeGreaterThan(40);
      expect(t.annotations, t.name).toBeDefined();
      // The company and the person come only from the verified token, never from a tool's arguments.
      const fields = Object.keys(t.inputSchema.properties ?? {}).map((f) => f.toLowerCase());
      for (const forbidden of ["org_id", "orgid", "organization_id", "company_id", "user_id", "userid", "tenant_id"]) {
        expect(fields, `${t.name} takes ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("marks the read tools read-only, and only the purchase-order cancel as destructive", async () => {
    const { result } = await demoStaff.rpc<{ tools: { name: string; annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } }[] }>("tools/list", {});
    const byName = Object.fromEntries(result!.tools.map((t) => [t.name, t.annotations]));
    for (const read of ["show_stock", "list_suppliers", "list_stock_movements", "open_reorder_form", "get_purchase_order", "list_purchase_orders", "show_inventory_dashboard", "get_company_settings", "get_my_plan"]) {
      expect(byName[read]!.readOnlyHint, read).toBe(true);
    }
    for (const write of ["record_stock_movement", "record_stock_count", "add_product", "update_product", "create_purchase_order", "approve_purchase_order", "receive_purchase_order"]) {
      expect(byName[write]!.readOnlyHint, write).toBe(false);
      expect(byName[write]!.destructiveHint, write).not.toBe(true);
    }
    expect(byName.cancel_purchase_order!.destructiveHint).toBe(true);
    expect(byName.remove_member!.destructiveHint).toBe(true);
  });

  it("links each screen to the tools that show it", async () => {
    const { result } = await demoStaff.rpc<{ tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] }>("tools/list", {});
    const linked = Object.fromEntries(result!.tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual({
      show_stock: WIDGETS.stockTable.uri,
      open_reorder_form: WIDGETS.reorderForm.uri,
      create_purchase_order: WIDGETS.poCard.uri,
      get_purchase_order: WIDGETS.poCard.uri,
      approve_purchase_order: WIDGETS.poCard.uri,
      receive_purchase_order: WIDGETS.poCard.uri,
      cancel_purchase_order: WIDGETS.poCard.uri,
      show_inventory_dashboard: WIDGETS.dashboard.uri,
      get_my_plan: WIDGETS.myPlan.uri,
    });
  });
});

describe("show_stock", () => {
  it("lists the active products, low and out first, with a status, the value at cost and the supplier", async () => {
    const stock = await demoStaff.ok<{ currency: string; rows: StockRow[]; counts: Record<string, number>; truncated: boolean }>("show_stock");
    expect(stock.currency).toBe("PKR");
    expect(stock.counts).toEqual(DEMO_COUNTS);
    expect(stock.rows.map((r) => r.sku)).not.toContain("TEA-900G"); // inactive
    expect(stock.rows[0]).toMatchObject({ sku: "OIL-5L", on_hand: 0, status: "out", supplier: "Lahore Oil Mills" });
    expect(stock.rows.slice(1, 4).every((r) => r.status === "low")).toBe(true);
    expect(stock.rows.find((r) => r.sku === "RICE-5KG")).toMatchObject({ on_hand: 120, status: "ok", stock_value: 216000 });
    expect(stock.rows.find((r) => r.sku === "SUGAR-1KG")).toMatchObject({ status: "low", supplier: null });
    expect(stock.truncated).toBe(false);
  });

  it("filters by a word, a category and a status (low includes out)", async () => {
    const rice = await demoStaff.ok<{ rows: StockRow[] }>("show_stock", { search: "rice" });
    expect(rice.rows.map((r) => r.sku).sort()).toEqual(["RICE-25KG", "RICE-5KG"]);
    const snacks = await demoStaff.ok<{ rows: StockRow[] }>("show_stock", { category: "snacks" });
    expect(snacks.rows.map((r) => r.sku).sort()).toEqual(["BISCUIT-CTN", "CHIPS-BOX"]);
    const low = await demoStaff.ok<{ rows: StockRow[] }>("show_stock", { status: "low" });
    expect(low.rows.map((r) => r.sku).sort()).toEqual(["BISCUIT-CTN", "OIL-5L", "RICE-25KG", "SUGAR-1KG"]);
    const out = await demoStaff.ok<{ rows: StockRow[] }>("show_stock", { status: "out" });
    expect(out.rows.map((r) => r.sku)).toEqual(["OIL-5L"]);
  });

  it("says when more products match than the limit", async () => {
    const two = await demoStaff.ok<{ rows: StockRow[]; truncated: boolean }>("show_stock", { limit: 2 });
    expect(two.rows).toHaveLength(2);
    expect(two.truncated).toBe(true);
  });

  it("answers in text too, for a client without screens, labelled as company data", async () => {
    const result = await demoStaff.tool("show_stock", { status: "out" });
    expect(textOf(result)).toContain("1 product(s)");
    expect(textOf(result)).toContain("OIL-5L");
    expect(textOf(result)).toContain(DATA_NOTICE);
  });
});

describe("suppliers and movements", () => {
  it("lists the suppliers with their terms and how many active products each supplies", async () => {
    const { suppliers } = await demoStaff.ok<{ suppliers: { name: string; lead_time_days: number; payment_terms: string; products: number; notes: string | null }[] }>("list_suppliers");
    expect(suppliers.map((s) => [s.name, s.products])).toEqual([
      ["Karachi Rice Traders", 2],
      ["Lahore Oil Mills", 2],
      ["Punjab Snacks Co", 2],
    ]);
    expect(suppliers.find((s) => s.name === "Lahore Oil Mills")).toMatchObject({ lead_time_days: 7, payment_terms: "Cash on delivery", notes: INJECTION });
  });

  it("lists a product's movements newest first", async () => {
    const { movements } = await demoStaff.ok<{ movements: { kind: string; quantity: number; reference: string | null }[] }>("list_stock_movements", { sku: "rice-5kg" });
    expect(movements.map((m) => [m.kind, m.quantity])).toEqual([
      ["sale", -5],
      ["sale", -10],
      ["receipt", 50],
      ["count", 85],
    ]);
    expect(movements[2]!.reference).toBe("PO-0001");
  });

  it("refuses an unknown SKU with a message the model can act on", async () => {
    const result = await demoStaff.tool("list_stock_movements", { sku: "NOPE-1" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/No product with SKU "NOPE-1".*show_stock/);
  });
});

describe("recording stock", () => {
  let staff: ReturnType<typeof as>;
  beforeAll(async () => {
    staff = as(callerOf(await freshCompany(SMALL_SHOP), "member"));
  });

  it("takes a sale off the stock and puts a return back", async () => {
    const sale = await staff.ok<{ change: number; on_hand: number }>("record_stock_movement", { sku: "PEN-BLUE", kind: "sale", quantity: 3 });
    expect(sale).toMatchObject({ change: -3, on_hand: 6 });
    const back = await staff.ok<{ change: number; on_hand: number }>("record_stock_movement", { sku: "pen-blue", kind: "return", quantity: 1, note: "Unopened" });
    expect(back).toMatchObject({ change: 1, on_hand: 7 });
  });

  it("never lets stock go below zero, and changes nothing when it refuses", async () => {
    const result = await staff.tool("record_stock_movement", { sku: "PEN-BLUE", kind: "sale", quantity: 500 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/below zero|only \d+/i);
    expect((await stockOf(staff, "PEN-BLUE"))!.on_hand).toBe(7);
  });

  it("takes stock out with a negative adjustment, but wants a positive number for the other kinds", async () => {
    const damaged = await staff.ok<{ on_hand: number }>("record_stock_movement", { sku: "PEN-BLUE", kind: "adjustment", quantity: -2, note: "Ink leaked" });
    expect(damaged.on_hand).toBe(5);
    const wrongSign = await staff.tool("record_stock_movement", { sku: "PEN-BLUE", kind: "receipt", quantity: -2 });
    expect(wrongSign.isError).toBe(true);
    expect(textOf(wrongSign)).toContain("positive quantity");
    expect((await stockOf(staff, "PEN-BLUE"))!.on_hand).toBe(5);
  });

  it("records a shelf count as the difference from the system's number", async () => {
    const same = await staff.ok<{ change: number; on_hand: number }>("record_stock_count", { sku: "PAD-A4", counted: 3 });
    expect(same).toMatchObject({ change: 0, on_hand: 3 });
    const off = await staff.tool("record_stock_count", { sku: "PAD-A4", counted: 7, note: "Found a box behind the shelf" });
    expect(off.structuredContent).toMatchObject({ change: 4, on_hand: 7 });
    expect(textOf(off)).toContain("+4");
    expect((await stockOf(staff, "PAD-A4"))!.on_hand).toBe(7);
  });
});

describe("the catalog (managers only)", () => {
  let orgId: string;
  beforeAll(async () => {
    orgId = await freshCompany(SMALL_SHOP);
  });

  it("refuses staff, and lets a manager add a product with its opening stock", async () => {
    const staff = as(callerOf(orgId, "member"));
    const refused = await staff.tool("add_product", { sku: "INK-1", name: "Ink bottle", unit_cost: 120 });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    const manager = as(callerOf(orgId, "admin"));
    const added = await manager.ok("add_product", { sku: "ink-1", name: "Ink bottle", unit_cost: 120, unit: "pcs", supplier: "Corner Wholesale", opening_stock: 12 });
    expect(added).toEqual({ sku: "INK-1", added: true });
    expect(await stockOf(staff, "INK-1")).toMatchObject({ on_hand: 12, supplier: "Corner Wholesale" });
  });

  it("refuses a SKU that exists and a supplier that does not, adding nothing", async () => {
    const manager = as(callerOf(orgId, "admin"));
    const twice = await manager.tool("add_product", { sku: "INK-1", name: "Another", unit_cost: 1 });
    expect(twice.isError).toBe(true);
    expect(textOf(twice)).toContain("already exists");
    const unknown = await manager.tool("add_product", { sku: "INK-2", name: "Ink 2", unit_cost: 1, supplier: "Nobody Ltd" });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("No supplier named");
    expect(await stockOf(manager, "INK-2")).toBeUndefined();
  });

  it("changes a product, and a deactivated product leaves the stock list and cannot move", async () => {
    const manager = as(callerOf(orgId, "admin"));
    expect((await manager.tool("update_product", { sku: "INK-1" })).isError).toBe(true); // nothing to change
    await manager.ok("update_product", { sku: "INK-1", reorder_point: 20 });
    expect((await stockOf(manager, "INK-1"))!.status).toBe("low");
    await manager.ok("update_product", { sku: "INK-1", active: false });
    expect(await stockOf(manager, "INK-1")).toBeUndefined();
    const moved = await manager.tool("record_stock_movement", { sku: "INK-1", kind: "sale", quantity: 1 });
    expect(moved.isError).toBe(true);
    expect(textOf(moved)).toContain("no longer active");
  });

  it("adds a supplier once (names are unique without regard to case)", async () => {
    const manager = as(callerOf(orgId, "admin"));
    await manager.ok("add_supplier", { name: "Second Source", email: "orders@second.example", lead_time_days: 10, payment_terms: "Net 45" });
    const again = await manager.tool("add_supplier", { name: "SECOND SOURCE" });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("already exists");
    const { suppliers } = await manager.ok<{ suppliers: { name: string }[] }>("list_suppliers");
    expect(suppliers.map((s) => s.name)).toEqual(["Corner Wholesale", "Second Source"]);
  });
});

describe("the reorder form", () => {
  it("suggests what is low, counting what is already on order, grouped by supplier", async () => {
    const form = await demoStaff.ok<{
      currency: string;
      approval_threshold: number;
      can_approve: boolean;
      suggestions: { sku: string; on_hand: number; on_order: number; suggested_qty: number; supplier: string | null }[];
      products: { sku: string }[];
      suppliers: { name: string }[];
    }>("open_reorder_form");
    expect(form).toMatchObject({ currency: "PKR", approval_threshold: 50000, can_approve: false });
    // OIL-5L is out, but PO-0002 already has 40 on the way, so it is not suggested again.
    expect(form.suggestions.map((s) => [s.sku, s.suggested_qty, s.supplier])).toEqual([
      ["RICE-25KG", 22, "Karachi Rice Traders"],
      ["BISCUIT-CTN", 10, "Punjab Snacks Co"],
      ["SUGAR-1KG", 240, null],
    ]);
    expect(form.products).toHaveLength(7);
    expect(form.suppliers.map((s) => s.name)).toEqual(DEMO.suppliers.map((s) => s.name));
    expect((await demoManager.ok<{ can_approve: boolean }>("open_reorder_form")).can_approve).toBe(true);
  });
});

describe("purchase orders", () => {
  let orgId: string;
  let staff: ReturnType<typeof as>;
  let manager: ReturnType<typeof as>;
  beforeAll(async () => {
    orgId = await freshCompany(SMALL_SHOP);
    staff = as(callerOf(orgId, "member"));
    manager = as(callerOf(orgId, "admin"));
  });

  it("approves an order below the threshold as it is made, and prices it from the product", async () => {
    const card = await staff.ok<Card>("create_purchase_order", { supplier: "Corner Wholesale", lines: [{ sku: "PEN-BLUE", quantity: 10 }], note: "Monthly top-up" });
    expect(card.purchase_order).toMatchObject({ po_no: "PO-0001", status: "approved", supplier: "Corner Wholesale", total: 3000 });
    expect(card.purchase_order.lines).toEqual([expect.objectContaining({ sku: "PEN-BLUE", quantity: 10, unit_cost: 300 })]);
    expect(card.purchase_order.approved_at).not.toBeNull();
    expect(card.can_approve).toBe(false);
  });

  it("leaves an order at or above the threshold waiting for a manager", async () => {
    const card = await staff.ok<Card>("create_purchase_order", { supplier: "corner wholesale", lines: [{ sku: "PAD-A4", quantity: 100 }] });
    expect(card.purchase_order).toMatchObject({ po_no: "PO-0002", status: "submitted", total: 65000 });
    expect(card.next_step).toMatch(/manager/i);
  });

  it("refuses a line twice, an unknown product and an unknown supplier, saving nothing", async () => {
    for (const [args, message] of [
      [{ supplier: "Corner Wholesale", lines: [{ sku: "PEN-BLUE", quantity: 1 }, { sku: "pen-blue", quantity: 2 }] }, "appears twice"],
      [{ supplier: "Corner Wholesale", lines: [{ sku: "NOPE-9", quantity: 1 }] }, "No product with SKU"],
      [{ supplier: "Nobody Ltd", lines: [{ sku: "PEN-BLUE", quantity: 1 }] }, "No supplier named"],
    ] as const) {
      const result = await staff.tool("create_purchase_order", args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(message);
    }
    const { orders } = await staff.ok<{ orders: { po_no: string }[] }>("list_purchase_orders");
    expect(orders.map((o) => o.po_no)).toEqual(["PO-0002", "PO-0001"]);
  });

  it("finds an order by number in any case, and says so when there is none", async () => {
    const card = await staff.ok<Card>("get_purchase_order", { po_no: "po-0002" });
    expect(card.purchase_order.status).toBe("submitted");
    const missing = await staff.tool("get_purchase_order", { po_no: "PO-9999" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("No purchase order PO-9999");
  });

  it("lets only a manager approve, after typing APPROVE", async () => {
    const refused = await staff.tool("approve_purchase_order", { po_no: "PO-0002" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    const asked = await manager.tool("approve_purchase_order", { po_no: "PO-0002" });
    expect(asked.isError).toBe(true);
    expect(asked.structuredContent).toMatchObject({ confirmation: "needed", confirm_word: "APPROVE" });
    expect((await staff.ok<Card>("get_purchase_order", { po_no: "PO-0002" })).purchase_order.status).toBe("submitted");
    const approved = await confirmedCall((args) => manager.tool("approve_purchase_order", args), { po_no: "PO-0002" });
    expect(approved.isError, textOf(approved)).toBeFalsy();
    expect((approved.structuredContent as Card).purchase_order.status).toBe("approved");
    const twice = await manager.tool("approve_purchase_order", { po_no: "PO-0002" });
    expect(twice.isError).toBe(true);
    expect(textOf(twice)).toContain("status is approved");
  });

  it("receives an approved order once, adding every line to stock", async () => {
    const before = (await stockOf(staff, "PAD-A4"))!.on_hand;
    const received = await staff.ok<Card>("receive_purchase_order", { po_no: "PO-0002" });
    expect(received.purchase_order.status).toBe("received");
    expect((await stockOf(staff, "PAD-A4"))!.on_hand).toBe(before + 100);
    const again = await staff.tool("receive_purchase_order", { po_no: "PO-0002" });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("status is received");
    expect((await stockOf(staff, "PAD-A4"))!.on_hand).toBe(before + 100);
    const { movements } = await staff.ok<{ movements: { kind: string; reference: string | null }[] }>("list_stock_movements", { sku: "PAD-A4", limit: 1 });
    expect(movements[0]).toMatchObject({ kind: "receipt", reference: "PO-0002" });
  });

  it("does not receive an order that is still waiting for approval", async () => {
    const waiting = await staff.ok<Card>("create_purchase_order", { supplier: "Corner Wholesale", lines: [{ sku: "PAD-A4", quantity: 90 }] });
    const result = await staff.tool("receive_purchase_order", { po_no: waiting.purchase_order.po_no });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("status is submitted");
  });

  it("lets only a manager cancel, after typing CANCEL, and never a received order", async () => {
    const refused = await staff.tool("cancel_purchase_order", { po_no: "PO-0003" });
    expect(refused.isError).toBe(true);
    const cancelled = await confirmedCall((args) => manager.tool("cancel_purchase_order", args), { po_no: "PO-0003" });
    expect(cancelled.isError, textOf(cancelled)).toBeFalsy();
    expect((cancelled.structuredContent as Card).purchase_order.status).toBe("cancelled");
    const received = await manager.tool("cancel_purchase_order", { po_no: "PO-0002" });
    expect(received.isError).toBe(true);
    expect(textOf(received)).toContain("cannot be cancelled");
  });

  it("lists orders newest first, and by status", async () => {
    const { orders } = await staff.ok<{ orders: { po_no: string; status: string; lines: number; total: number }[] }>("list_purchase_orders");
    expect(orders.map((o) => [o.po_no, o.status])).toEqual([
      ["PO-0003", "cancelled"],
      ["PO-0002", "received"],
      ["PO-0001", "approved"],
    ]);
    const approved = await staff.ok<{ orders: { po_no: string }[] }>("list_purchase_orders", { status: "approved" });
    expect(approved.orders.map((o) => o.po_no)).toEqual(["PO-0001"]);
  });
});

describe("the demo company's purchase orders", () => {
  it("lists them newest first with their totals", async () => {
    const { orders } = await demoStaff.ok<{ orders: { po_no: string; status: string; total: number }[] }>("list_purchase_orders");
    expect(orders.map((o) => [o.po_no, o.status, o.total])).toEqual([
      ["PO-0002", "submitted", 104000],
      ["PO-0003", "approved", 33000],
      ["PO-0001", "received", 90000],
    ]);
  });

  it("shows when an approved order is expected, from the supplier's lead time", async () => {
    const result = await demoStaff.tool("get_purchase_order", { po_no: "PO-0003" });
    expect(textOf(result)).toMatch(/Expected by \d{4}-\d{2}-\d{2}/);
    expect((result.structuredContent as Card).purchase_order).toMatchObject({ supplier: "Punjab Snacks Co", status: "approved" });
  });
});

describe("the inventory dashboard", () => {
  it("counts the headline numbers, the days, the top sellers and what is low", async () => {
    const board = await demoStaff.ok<{
      currency: string;
      days: number;
      kpis: Record<string, number>;
      daily: { day: string; sold: number; received: number }[];
      top_sellers: { sku: string; sold: number }[];
      reorder: StockRow[];
    }>("show_inventory_dashboard", {});
    expect(board.currency).toBe("PKR");
    expect(board.kpis).toEqual({ products: 7, stock_value: 343400, low: 3, out_of_stock: 1, open_pos: 2, open_po_value: 137000, awaiting_approval: 1 });
    expect(board.days).toBe(30);
    expect(board.daily).toHaveLength(30);
    expect(board.daily.reduce((sum, d) => sum + d.sold, 0)).toBe(50);
    expect(board.daily.reduce((sum, d) => sum + d.received, 0)).toBe(50);
    expect(board.top_sellers.map((t) => [t.sku, t.sold])).toEqual([
      ["RICE-5KG", 15],
      ["OIL-1L", 15],
      ["OIL-5L", 12],
      ["CHIPS-BOX", 8],
    ]);
    expect(board.reorder.map((r) => r.sku).sort()).toEqual(["BISCUIT-CTN", "OIL-5L", "RICE-25KG", "SUGAR-1KG"]);
  });

  it("covers the period asked for", async () => {
    const week = await demoStaff.ok<{ daily: unknown[]; days: number }>("show_inventory_dashboard", { days: 7 });
    expect(week.days).toBe(7);
    expect(week.daily).toHaveLength(7);
    const result = await demoStaff.tool("show_inventory_dashboard", { days: 3 });
    expect(result.isError).toBe(true); // 7 to 90 days
  });
});

describe("company settings", () => {
  it("shows the defaults until a manager changes them", async () => {
    const settings = await demoStaff.ok("get_company_settings");
    expect(settings).toMatchObject({ currency: "PKR", po_approval_threshold: 50000, updated_at: null });
  });

  it("lets only a manager change the approval threshold, and the next order follows it", async () => {
    const orgId = await freshCompany(SMALL_SHOP);
    const staff = as(callerOf(orgId, "member"));
    const refused = await staff.tool("update_company_settings", { po_approval_threshold: 0 });
    expect(refused.isError).toBe(true);
    const manager = as(callerOf(orgId, "admin"));
    const changed = await manager.ok<{ po_approval_threshold: number; currency: string }>("update_company_settings", { po_approval_threshold: 0, currency: "USD" });
    expect(changed).toMatchObject({ po_approval_threshold: 0, currency: "USD" });
    const card = await staff.ok<Card>("create_purchase_order", { supplier: "Corner Wholesale", lines: [{ sku: "PEN-BLUE", quantity: 1 }] });
    expect(card.purchase_order.status).toBe("submitted"); // 0: every order needs a manager
    expect(card.currency).toBe("USD");
    expect((await staff.ok<{ currency: string }>("show_stock")).currency).toBe("USD");
  });
});

describe("the writer company", () => {
  it("starts with its two products, untouched by the other tests", async () => {
    const stock = await as(callerOf(WRITER_COMPANY)).ok<{ rows: StockRow[] }>("show_stock");
    expect(stock.rows.map((r) => [r.sku, r.on_hand])).toEqual([
      ["GADGET-1", 10],
      ["WIDGET-1", 20],
    ]);
  });
});

describe("the database role behind the tools", () => {
  it("is stockroom_app: no superuser, no BYPASSRLS, and no DELETE on the inventory tables", async () => {
    await asOwner(async (owner) => {
      const role = await owner.query<{ rolsuper: boolean; rolbypassrls: boolean }>("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'");
      expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
      for (const table of ["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "company_settings"]) {
        const can = await owner.query<{ del: boolean }>("SELECT has_table_privilege('stockroom_app', $1, 'DELETE') AS del", [`public.${table}`]);
        expect(can.rows[0]!.del, table).toBe(false);
      }
      const forced = await owner.query<{ relname: string; relforcerowsecurity: boolean }>(
        "SELECT relname, relforcerowsecurity FROM pg_class WHERE relname = ANY($1) ORDER BY relname",
        [["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "company_settings"]],
      );
      expect(forced.rows.every((r) => r.relforcerowsecurity)).toBe(true);
      expect(forced.rows).toHaveLength(6);
    });
  });
});

