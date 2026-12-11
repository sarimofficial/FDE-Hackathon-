// The widgets: served as MCP Apps UI resources, the tools linked to them, and the widgets' own logic. Calls go through
// the real MCP path (createMcpHandler + createServer, test/mcp.ts), as a host would, including the calls a widget makes
// back through the host with app.callServerTool (the reorder form's create_purchase_order, the card's
// receive_purchase_order, the dashboard's period buttons).
//
// The widgets' logic lives in plain TypeScript modules beside the React screens (widgets/**/<name>.ts), so it is
// imported straight into the Workers test runtime here, as the step-20 tests did; the .tsx screens are not.
import { beforeAll, describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import { DEMO, DEMO_COMPANY, OTHER_COMPANY, OTHER_SECRETS } from "./fixtures";
import { as, callerOf, freshCompany, textOf, type ToolResult } from "./mcp";
import type { CompanySeed } from "./seed";
import { dayLabel, money, niceMax, plural, quantity, shortNumber, sortRows } from "../widgets/shared/format";
import { filterRows, REORDER_MESSAGE, STATUS_TEXT, STATUS_TONE, stockValue, type StockRow, type StockTable } from "../widgets/stock-table/stock";
import {
  addable,
  draftsFrom,
  draftTotal,
  emptyDraft,
  included,
  lineFor,
  MAX_LINES,
  needsApproval,
  orderArguments,
  problems,
  type Draft,
  type ReorderData,
} from "../widgets/reorder-form/reorder";
import { actionsFor, approveMessage, cancelMessage, PO_STATUS_TEXT, PO_STATUS_TONE, timeline, totalUnits, type PoCardData, type PurchaseOrder } from "../widgets/po-card/po";
import { dailyPairs, PERIODS, periodTotals, sellerBars, toneOf, type Dashboard } from "../widgets/dashboard/dashboard";

const MIME = "text/html;profile=mcp-app";
// The same limit scripts/build-widgets.mjs enforces.
const BUDGET_BYTES = 512 * 1024;

type Listed = { resources: { uri: string; name: string; description?: string; mimeType?: string }[] };
type Read = { contents: { uri: string; mimeType?: string; text?: string; _meta?: { ui?: Record<string, unknown> } }[] };
type Annotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
type ListedTool = { name: string; description?: string; annotations?: Annotations; _meta?: { ui?: { resourceUri?: string } } };

const demoStaff = as(callerOf(DEMO_COMPANY, "member"));
const otherStaff = as(callerOf(OTHER_COMPANY, "member"));
const widgets = Object.values(WIDGETS);

async function toolList(client = demoStaff): Promise<Map<string, ListedTool>> {
  const { result } = await client.rpc<{ tools: ListedTool[] }>("tools/list", {});
  return new Map(result!.tools.map((tool) => [tool.name, tool]));
}

// A tool call the server must refuse, whichever way it refuses: a JSON-RPC error (the SDK's input check) or a tool
// result marked isError. Returns the refusal's text.
async function refusal(client: ReturnType<typeof as>, name: string, args: Record<string, unknown>): Promise<string> {
  const reply = await client.rpc<ToolResult>("tools/call", { name, arguments: args });
  if (reply.error) return reply.error.message;
  expect(reply.result!.isError, `${name} was not refused: ${textOf(reply.result!)}`).toBe(true);
  return textOf(reply.result!);
}

// ---------- The widgets as UI resources ----------

describe("widgets as UI resources", () => {
  it("lists the five widgets as MCP Apps resources, with their descriptions", async () => {
    const listed = (await demoStaff.rpc<Listed>("resources/list", {})).result!;
    const ui = listed.resources.filter((resource) => resource.uri.startsWith("ui://"));
    expect(ui.map((resource) => resource.uri).sort()).toEqual(widgets.map((widget) => widget.uri).sort());
    for (const widget of widgets) {
      const found = ui.find((resource) => resource.uri === widget.uri)!;
      expect(found.uri).toMatch(/^ui:\/\/stockroom\/[a-z-]+\.html$/);
      expect(found.mimeType, widget.uri).toBe(MIME);
      expect(found.name, widget.uri).toBe(widget.name);
      expect(found.description, widget.uri).toBe(widget.description);
    }
  });

  it.each(widgets.map((widget) => [widget.name, widget] as const))("serves %s as one self-contained HTML file", async (_name, widget) => {
    const read = (await demoStaff.rpc<Read>("resources/read", { uri: widget.uri })).result!;
    expect(read.contents).toHaveLength(1);
    const [content] = read.contents;
    expect(content!.uri).toBe(widget.uri);
    expect(content!.mimeType).toBe(MIME);
    expect(content!._meta?.ui?.prefersBorder).toBe(true);
    // No csp: the widget may load nothing from outside.
    expect(content!._meta?.ui?.csp).toBeUndefined();
    const html = content!.text!;
    expect(html).toBe(widget.html);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<div id="root"></div>');
    expect(new TextEncoder().encode(html).length).toBeLessThan(BUDGET_BYTES);
    // Everything inlined: no script or stylesheet from another address.
    expect(html).not.toMatch(/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
    expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/<link\b[^>]*\bhref\s*=/i);
  });

  it("serves every company the same static HTML, with no company's data in it", async () => {
    // Words that would only be in a widget if a company's rows had been baked into it.
    const companyData = [
      DEMO_COMPANY,
      OTHER_COMPANY,
      ...OTHER_SECRETS,
      ...DEMO.suppliers.flatMap((supplier) => [supplier.name, supplier.email ?? supplier.name]),
      ...DEMO.products.flatMap((product) => [product.sku, product.name]),
    ];
    for (const widget of widgets) {
      const demo = (await demoStaff.rpc<Read>("resources/read", { uri: widget.uri })).result!;
      const other = (await otherStaff.rpc<Read>("resources/read", { uri: widget.uri })).result!;
      expect(other.contents[0]!.text, widget.uri).toBe(demo.contents[0]!.text);
      for (const word of companyData) expect(demo.contents[0]!.text, `${widget.uri} contains ${word}`).not.toContain(word);
    }
  });
});

// ---------- The tools linked to the widgets ----------

describe("the tools linked to the widgets", () => {
  // Each widget, the tools that show it, and what their annotations must say.
  const LINKS: [tool: string, widget: keyof typeof WIDGETS, annotations: Annotations][] = [
    ["show_stock", "stockTable", { readOnlyHint: true, destructiveHint: false }],
    ["open_reorder_form", "reorderForm", { readOnlyHint: true, destructiveHint: false }],
    ["create_purchase_order", "poCard", { readOnlyHint: false, destructiveHint: false, idempotentHint: false }],
    ["get_purchase_order", "poCard", { readOnlyHint: true, destructiveHint: false }],
    ["approve_purchase_order", "poCard", { readOnlyHint: false, destructiveHint: false, idempotentHint: true }],
    ["receive_purchase_order", "poCard", { readOnlyHint: false, destructiveHint: false, idempotentHint: true }],
    ["cancel_purchase_order", "poCard", { readOnlyHint: false, destructiveHint: true }],
    ["show_inventory_dashboard", "dashboard", { readOnlyHint: true, destructiveHint: false }],
    ["get_my_plan", "myPlan", { readOnlyHint: true, destructiveHint: false }],
  ];

  it.each(LINKS)("links %s to the %s widget, with its annotations", async (name, widget, annotations) => {
    const tool = (await toolList()).get(name)!;
    expect(tool._meta?.ui?.resourceUri).toBe(WIDGETS[widget].uri);
    expect(tool.annotations).toMatchObject({ ...annotations, openWorldHint: false });
  });

  it("gives every widget at least one tool, and links no other tool to a widget", async () => {
    const tools = await toolList();
    const linked = [...tools.values()].filter((tool) => tool._meta?.ui?.resourceUri);
    expect(linked.map((tool) => tool.name).sort()).toEqual(LINKS.map(([name]) => name).sort());
    for (const widget of widgets) expect(linked.some((tool) => tool._meta!.ui!.resourceUri === widget.uri), widget.uri).toBe(true);
    // The tools without a screen stay plain tools (list_purchase_orders answers in text and rows only).
    expect(tools.get("list_purchase_orders")!._meta?.ui).toBeUndefined();
  });

  it("still answers in text and structured content, for clients without widgets", async () => {
    const calls: [name: string, args: Record<string, unknown>, says: string[]][] = [
      ["show_stock", {}, ["OIL-5L", "out of stock"]],
      ["open_reorder_form", {}, ["RICE-25KG", "approval"]],
      ["get_purchase_order", { po_no: "PO-0002" }, ["PO-0002", "Lahore Oil Mills", "submitted"]],
      ["show_inventory_dashboard", { days: 7 }, ["7 products", "Top sellers"]],
      ["get_my_plan", {}, ["Plan:", "units this month"]],
    ];
    for (const [name, args, says] of calls) {
      const result = await demoStaff.tool(name, args);
      expect(result.isError, `${name}: ${textOf(result)}`).toBeFalsy();
      expect(result.structuredContent, name).toBeDefined();
      for (const words of says) expect(result.content[0]!.text, name).toContain(words);
    }
  });
});

// ---------- The stock table ----------

describe("show_stock and the stock table", () => {
  it("filters a real answer the same way show_stock's own status and search filters do", async () => {
    const all = await demoStaff.ok<StockTable>("show_stock");
    const low = await demoStaff.ok<StockTable>("show_stock", { status: "low" });
    const out = await demoStaff.ok<StockTable>("show_stock", { status: "out" });
    const rice = await demoStaff.ok<StockTable>("show_stock", { search: "rice" });
    const skus = (rows: StockRow[]) => rows.map((row) => row.sku).sort();
    expect(skus(filterRows(all.rows, "all", ""))).toEqual(skus(all.rows));
    expect(skus(filterRows(all.rows, "low", ""))).toEqual(skus(low.rows));
    expect(skus(filterRows(all.rows, "out", ""))).toEqual(skus(out.rows));
    expect(skus(filterRows(all.rows, "all", "  RICE "))).toEqual(skus(rice.rows));
    // The table's total value is the dashboard's stock value: both count the active products at cost.
    const board = await demoStaff.ok<Dashboard>("show_inventory_dashboard", { days: 7 });
    expect(stockValue(all.rows)).toBe(board.kpis.stock_value);
    // Every row has a badge text and tone for its status.
    for (const row of all.rows) {
      expect(STATUS_TEXT[row.status], row.sku).toBeTruthy();
      expect(STATUS_TONE[row.status], row.sku).toBeTruthy();
    }
  });

  const row = (sku: string, name: string, category: string, status: StockRow["status"], stock_value: number): StockRow => ({
    sku, name, category, unit: "pcs", on_hand: 1, reorder_point: 1, reorder_qty: 1, unit_cost: 1, stock_value, status, supplier: null,
  });
  const rows = [row("RICE-5KG", "Basmati Rice", "Rice", "ok", 100), row("OIL-5L", "Cooking Oil", "Oil", "out", 0), row("TEA-1", "Green tea", "Grocery", "low", 50)];

  it("shows all, the ones to reorder (low includes out) or only those out", () => {
    expect(filterRows(rows, "all", "").map((r) => r.sku)).toEqual(["RICE-5KG", "OIL-5L", "TEA-1"]);
    expect(filterRows(rows, "low", "").map((r) => r.sku)).toEqual(["OIL-5L", "TEA-1"]);
    expect(filterRows(rows, "out", "").map((r) => r.sku)).toEqual(["OIL-5L"]);
  });

  it("searches the name, the SKU and the category without regard to case, and leaves the input alone", () => {
    expect(filterRows(rows, "all", "basmati").map((r) => r.sku)).toEqual(["RICE-5KG"]);
    expect(filterRows(rows, "all", "oil-5").map((r) => r.sku)).toEqual(["OIL-5L"]);
    expect(filterRows(rows, "all", "GROCERY").map((r) => r.sku)).toEqual(["TEA-1"]);
    expect(filterRows(rows, "low", "rice")).toEqual([]);
    expect(filterRows(rows, "all", "   ")).toHaveLength(3);
    expect(rows.map((r) => r.sku)).toEqual(["RICE-5KG", "OIL-5L", "TEA-1"]);
    expect(stockValue(rows)).toBe(150);
    expect(stockValue([])).toBe(0);
  });

  it("asks the assistant for the reorder form in words, and never orders itself", () => {
    expect(REORDER_MESSAGE).toMatch(/reorder form/i);
    expect(STATUS_TEXT).toEqual({ ok: "In stock", low: "Low", out: "Out of stock" });
    expect(STATUS_TONE).toEqual({ ok: "ok", low: "warn", out: "bad" });
  });
});

// ---------- The reorder form and the purchase-order card, round trip ----------

// A company of the test's own: the orders placed here change no number another test expects. Two suppliers, one
// product low, one out, one fine, and one low with no usual supplier.
const FORM_SHOP: CompanySeed = {
  suppliers: [
    { name: "Hill Paper Co", email: "orders@hillpaper.example", lead_time_days: 3, payment_terms: "Net 30" },
    { name: "Valley Inks", lead_time_days: 6 },
  ],
  products: [
    { sku: "PAPER-A4", name: "A4 paper ream", unit: "pack", unit_cost: 900, reorder_point: 10, reorder_qty: 25, supplier: "Hill Paper Co", on_hand: 4 },
    { sku: "INK-BLK", name: "Black ink cartridge", unit: "pcs", unit_cost: 1500, reorder_point: 5, reorder_qty: 8, supplier: "Valley Inks", on_hand: 0 },
    { sku: "STAPLER", name: "Desk stapler", unit: "pcs", unit_cost: 700, reorder_point: 2, reorder_qty: 5, supplier: "Hill Paper Co", on_hand: 30 },
    { sku: "TAPE-ROLL", name: "Tape roll", unit: "box", unit_cost: 80, reorder_point: 20, reorder_qty: 50, on_hand: 6 },
  ],
};
// Another company, which tries to reach the form company's data.
const ATTACKER_SHOP: CompanySeed = {
  suppliers: [{ name: "Attacker Supplies", lead_time_days: 1 }],
  products: [{ sku: "ATK-1", name: "Attacker thing", unit: "pcs", unit_cost: 10, reorder_point: 1, reorder_qty: 1, supplier: "Attacker Supplies", on_hand: 5 }],
};

describe("open_reorder_form and the reorder form", () => {
  let formCompany: string;
  let staff: ReturnType<typeof as>;
  let manager: ReturnType<typeof as>;
  let attacker: ReturnType<typeof as>;
  let form: ReorderData;
  let drafts: Draft[];
  beforeAll(async () => {
    formCompany = await freshCompany(FORM_SHOP);
    staff = as(callerOf(formCompany, "member"));
    manager = as(callerOf(formCompany, "admin"));
    attacker = as(callerOf(await freshCompany(ATTACKER_SHOP), "member"));
  });

  const onHand = async (client: ReturnType<typeof as>, sku: string) =>
    (await client.ok<StockTable>("show_stock", { search: sku })).rows.find((r) => r.sku === sku)!.on_hand;

  it("fills the form with the caller's own suggestions, products and suppliers, one draft per supplier", async () => {
    form = await staff.ok<ReorderData>("open_reorder_form");
    expect(form).toMatchObject({ currency: "PKR", approval_threshold: 50000, can_approve: false });
    // Suggested: the reorder quantity plus what is missing up to the reorder point.
    expect(form.suggestions.map((s) => [s.sku, s.suggested_qty, s.supplier])).toEqual([
      ["PAPER-A4", 31, "Hill Paper Co"],
      ["INK-BLK", 13, "Valley Inks"],
      ["TAPE-ROLL", 64, null],
    ]);
    expect(form.products.map((p) => p.sku)).toEqual(["PAPER-A4", "INK-BLK", "STAPLER", "TAPE-ROLL"]);
    expect(form.suppliers).toEqual([
      { name: "Hill Paper Co", lead_time_days: 3 },
      { name: "Valley Inks", lead_time_days: 6 },
    ]);
    drafts = draftsFrom(form);
    expect(drafts.map((d) => [d.supplier, d.lines.map((l) => [l.sku, l.quantity, l.include])])).toEqual([
      ["Hill Paper Co", [["PAPER-A4", 31, true]]],
      ["Valley Inks", [["INK-BLK", 13, true]]],
      ["", [["TAPE-ROLL", 64, true]]],
    ]);
    // Another company's form shows none of it.
    const theirs = JSON.stringify(await attacker.ok("open_reorder_form"));
    for (const word of ["Hill Paper Co", "Valley Inks", "PAPER-A4", "A4 paper ream", "TAPE-ROLL"]) expect(theirs).not.toContain(word);
  });

  it("places the order the way the widget does: create_purchase_order called back with the form's arguments", async () => {
    const hill = drafts[0]!;
    // The person adds the supplier's stapler (offered first, as Hill Paper Co's own product) and places the order.
    const offered = addable(hill, form.products);
    expect(offered.map((p) => p.sku)).toEqual(["STAPLER", "INK-BLK", "TAPE-ROLL"]);
    hill.lines.push(lineFor(offered[0]!, 2));
    expect(problems(hill, form.suppliers)).toEqual([]);
    expect(draftTotal(hill)).toBe(31 * 900 + 2 * 700);
    expect(needsApproval(draftTotal(hill), form.approval_threshold)).toBe(false);
    const args = orderArguments(hill);
    expect(args).toEqual({ supplier: "Hill Paper Co", lines: [{ sku: "PAPER-A4", quantity: 31 }, { sku: "STAPLER", quantity: 2 }] });
    const placed = await staff.ok<PoCardData>("create_purchase_order", args);
    // Below the threshold, as the form said: approved at once, priced from the products, shown on the card.
    expect(placed.purchase_order).toMatchObject({ po_no: "PO-0001", status: "approved", supplier: "Hill Paper Co", total: draftTotal(hill) });
    expect(placed.purchase_order.lines.map((l) => [l.sku, l.quantity, l.unit_cost])).toEqual([
      ["PAPER-A4", 31, 900],
      ["STAPLER", 2, 700],
    ]);
    expect(placed.can_approve).toBe(false);
  });

  it("says in advance when an order will need a manager, and the server agrees", async () => {
    const valley = drafts[1]!;
    valley.lines[0]!.quantity = 40;
    expect(draftTotal(valley)).toBe(60000);
    expect(needsApproval(draftTotal(valley), form.approval_threshold)).toBe(true);
    const placed = await staff.ok<PoCardData>("create_purchase_order", orderArguments(valley));
    expect(placed.purchase_order).toMatchObject({ po_no: "PO-0002", status: "submitted", total: 60000 });
    expect(placed.next_step).toMatch(/manager/i);
    // Both orders now count as on order, so the next form suggests only the tape.
    const next = await staff.ok<ReorderData>("open_reorder_form");
    expect(next.suggestions.map((s) => s.sku)).toEqual(["TAPE-ROLL"]);
  });

  it("finds what is wrong with a draft before it is sent", () => {
    const loose = drafts[2]!;
    expect(problems(loose, form.suppliers)).toEqual(["Choose the supplier."]);
    expect(problems({ ...loose, supplier: "Nobody Ltd" }, form.suppliers)).toEqual(["Nobody Ltd is not one of the company's suppliers."]);
    const unticked: Draft = { ...loose, supplier: "Hill Paper Co", lines: loose.lines.map((l) => ({ ...l, include: false })) };
    expect(problems(unticked, form.suppliers)).toEqual(["Tick at least one product."]);
    expect(included(unticked)).toEqual([]);
    expect(draftTotal(unticked)).toBe(0);
    expect(orderArguments(unticked).lines).toEqual([]);
    for (const quantity of [0, 1.5, 100_001, Number.NaN]) {
      const bad: Draft = { ...loose, supplier: "Hill Paper Co", lines: [{ ...loose.lines[0]!, quantity }] };
      expect(problems(bad, form.suppliers), String(quantity)).toEqual(["TAPE-ROLL: the quantity must be a whole number from 1 to 100,000."]);
    }
    const tooMany: Draft = { id: 9, supplier: "Hill Paper Co", lines: Array.from({ length: MAX_LINES + 1 }, (_, i) => ({ ...loose.lines[0]!, sku: `X-${i}` })) };
    expect(problems(tooMany, form.suppliers)).toEqual([`One order holds at most ${MAX_LINES} products.`]);
    // With nothing to reorder, the form still opens with one empty draft.
    expect(draftsFrom({ ...form, suggestions: [] })).toEqual([emptyDraft(1)]);
    expect(needsApproval(50000, 50000)).toBe(true);
    expect(needsApproval(49999, 50000)).toBe(false);
  });

  it("cannot place an order in another company: the company comes from the caller, never the arguments", async () => {
    const countOrders = async () => (await staff.ok<{ orders: unknown[] }>("list_purchase_orders", { limit: 50 })).orders.length;
    const before = await countOrders();
    // The attacker sends its own valid order with the form company's ID added: refused (input schemas are strict),
    // or, were the field ever ignored, placed in the attacker's own company.
    const own = { supplier: "Attacker Supplies", lines: [{ sku: "ATK-1", quantity: 1 }] };
    for (const field of ["org_id", "orgId", "company_id", "tenant_id"]) {
      const reply = await attacker.rpc<ToolResult>("tools/call", { name: "create_purchase_order", arguments: { ...own, [field]: formCompany } });
      const refused = Boolean(reply.error) || reply.result?.isError === true;
      if (!refused) expect((reply.result!.structuredContent as unknown as PoCardData).purchase_order.supplier).toBe("Attacker Supplies");
      expect(refused, `${field} was accepted`).toBe(true);
    }
    // Without the field, the form company's supplier and product are simply not the attacker's.
    const theirs = orderArguments({ id: 1, supplier: "Hill Paper Co", lines: [lineFor(form.products.find((p) => p.sku === "PAPER-A4")!, 1)] });
    expect(await refusal(attacker, "create_purchase_order", theirs)).toContain("No supplier named");
    expect(await refusal(attacker, "create_purchase_order", { supplier: "Attacker Supplies", lines: [{ sku: "PAPER-A4", quantity: 1 }] })).toContain("No product with SKU");
    expect(await countOrders()).toBe(before);
    expect((await attacker.ok<{ orders: unknown[] }>("list_purchase_orders")).orders).toEqual([]);
    // Nor can it read the form company's card by number: its own PO-0001 does not exist.
    expect(await refusal(attacker, "get_purchase_order", { po_no: "PO-0001" })).toContain("No purchase order PO-0001");
  });

  it("records the delivery from the card: receive_purchase_order called back with the card's order number", async () => {
    const card = await staff.ok<PoCardData>("get_purchase_order", { po_no: "PO-0001" });
    expect(card.purchase_order.status).toBe("approved");
    // Staff may record a delivery, but not approve or cancel.
    expect(actionsFor(card.purchase_order.status, card.can_approve)).toEqual({ approve: false, receive: true, cancel: false });
    expect(timeline(card.purchase_order).map((step) => step.label)).toEqual(["Created", "Approved", "Expected by"]);
    expect(totalUnits(card.purchase_order)).toBe(33);
    const paperBefore = await onHand(staff, "PAPER-A4");
    const received = await staff.ok<PoCardData>("receive_purchase_order", { po_no: card.purchase_order.po_no });
    expect(received.purchase_order.status).toBe("received");
    expect(received.purchase_order.received_at).not.toBeNull();
    expect(actionsFor(received.purchase_order.status, received.can_approve)).toEqual({ approve: false, receive: false, cancel: false });
    expect(timeline(received.purchase_order).map((step) => step.label)).toEqual(["Created", "Approved", "Received"]);
    expect(await onHand(staff, "PAPER-A4")).toBe(paperBefore + 31);
    // A second press (a stale card) changes nothing.
    expect(await refusal(staff, "receive_purchase_order", { po_no: "PO-0001" })).toContain("status is received");
    expect(await onHand(staff, "PAPER-A4")).toBe(paperBefore + 31);
  });

  it("offers a manager approve and cancel on an order waiting for approval, and never receive", async () => {
    const card = await manager.ok<PoCardData>("get_purchase_order", { po_no: "PO-0002" });
    expect(card.can_approve).toBe(true);
    expect(actionsFor(card.purchase_order.status, card.can_approve)).toEqual({ approve: true, receive: false, cancel: true });
    expect(timeline(card.purchase_order).map((step) => step.label)).toEqual(["Created"]);
    // Even if a card pressed receive, the server checks the status again.
    expect(await refusal(staff, "receive_purchase_order", { po_no: "PO-0002" })).toContain("status is submitted");
    // Staff see the same order without the manager's buttons.
    const staffCard = await staff.ok<PoCardData>("get_purchase_order", { po_no: "PO-0002" });
    expect(actionsFor(staffCard.purchase_order.status, staffCard.can_approve)).toEqual({ approve: false, receive: false, cancel: false });
  });
});

// ---------- The purchase-order card's own logic ----------

describe("the purchase-order card's logic", () => {
  const po = (fields: Partial<PurchaseOrder>): PurchaseOrder => ({
    po_no: "PO-0042",
    status: "submitted",
    supplier: "S",
    supplier_email: null,
    lead_time_days: 5,
    payment_terms: "Net 30",
    note: null,
    created_at: "2026-12-01T10:00:00Z",
    created_by: "u",
    approved_at: null,
    approved_by: null,
    received_at: null,
    cancelled_at: null,
    expected_by: null,
    lines: [
      { line_no: 1, sku: "A", name: "A", unit: "pcs", quantity: 3, unit_cost: 10, line_total: 30 },
      { line_no: 2, sku: "B", name: "B", unit: "pcs", quantity: 4, unit_cost: 5, line_total: 20 },
    ],
    total: 50,
    ...fields,
  });

  it("offers each action only in the status and to the role that allows it", () => {
    expect(actionsFor("submitted", true)).toEqual({ approve: true, receive: false, cancel: true });
    expect(actionsFor("submitted", false)).toEqual({ approve: false, receive: false, cancel: false });
    expect(actionsFor("approved", true)).toEqual({ approve: false, receive: true, cancel: true });
    expect(actionsFor("approved", false)).toEqual({ approve: false, receive: true, cancel: false });
    for (const status of ["received", "cancelled"] as const) {
      for (const canApprove of [true, false]) expect(actionsFor(status, canApprove), status).toEqual({ approve: false, receive: false, cancel: false });
    }
  });

  it("tells the order's history oldest first, and when it is expected only while approved", () => {
    expect(timeline(po({}))).toEqual([{ label: "Created", at: "2026-12-01T10:00:00Z" }]);
    expect(timeline(po({ status: "approved", approved_at: "2026-12-02", expected_by: "2026-12-07" }))).toEqual([
      { label: "Created", at: "2026-12-01T10:00:00Z" },
      { label: "Approved", at: "2026-12-02" },
      { label: "Expected by", at: "2026-12-07" },
    ]);
    expect(timeline(po({ status: "received", approved_at: "2026-12-02", received_at: "2026-12-06", expected_by: "2026-12-07" })).map((s) => s.label)).toEqual([
      "Created",
      "Approved",
      "Received",
    ]);
    expect(timeline(po({ status: "cancelled", cancelled_at: "2026-12-03", expected_by: "2026-12-07" })).map((s) => s.label)).toEqual(["Created", "Cancelled"]);
    expect(totalUnits(po({}))).toBe(7);
  });

  it("names each status in words with a tone, and asks for decisions in chat messages", () => {
    for (const status of ["submitted", "approved", "received", "cancelled"] as const) {
      expect(PO_STATUS_TEXT[status], status).toBeTruthy();
      expect(PO_STATUS_TONE[status], status).toBeTruthy();
    }
    expect(PO_STATUS_TONE.received).toBe("ok");
    expect(PO_STATUS_TONE.submitted).toBe("warn");
    expect(approveMessage("PO-0042")).toBe("Approve purchase order PO-0042.");
    expect(cancelMessage("PO-0042")).toBe("Cancel purchase order PO-0042.");
  });
});

// ---------- The dashboard ----------

describe("show_inventory_dashboard and the dashboard", () => {
  it("answers each period button the way the widget calls it back, with one day per bar", async () => {
    expect([...PERIODS]).toEqual([7, 30, 90]);
    for (const days of PERIODS) {
      const result = await demoStaff.tool("show_inventory_dashboard", { days });
      expect(result.isError, textOf(result)).toBeFalsy();
      const board = result.structuredContent as unknown as Dashboard;
      expect(board.days).toBe(days);
      expect(board.daily).toHaveLength(days);
      const pairs = dailyPairs(board.daily);
      expect(pairs).toHaveLength(days);
      for (const pair of pairs) expect(pair.label, String(days)).toMatch(/^\d{1,2} [A-Z][a-z]{2}$/);
      // The widget's totals are the ones the text gives the model.
      const totals = periodTotals(board.daily);
      expect(result.content[0]!.text).toContain(`${totals.sold} unit(s) sold in the last ${days} days`);
      expect(totals.sold).toBe(50);
      const bars = sellerBars(board.top_sellers);
      expect(bars.map((bar) => bar.detail)).toEqual(board.top_sellers.map((seller) => seller.sku));
      expect(bars[0]).toEqual({ label: "Basmati Rice 5kg", value: 15, detail: "RICE-5KG" });
      expect(toneOf(board.kpis.out_of_stock, "bad")).toBe("bad");
      expect(toneOf(board.kpis.awaiting_approval, "warn")).toBe("warn");
    }
  });

  it("turns days into labelled pairs, sums the period and warns only when something needs action", () => {
    const daily = [
      { day: "2026-12-04", sold: 3, received: 0 },
      { day: "2026-12-05", sold: 0, received: 20 },
      { day: "2026-12-06", sold: 7, received: 5 },
    ];
    expect(dailyPairs(daily)).toEqual([
      { label: "4 Dec", first: 3, second: 0 },
      { label: "5 Dec", first: 0, second: 20 },
      { label: "6 Dec", first: 7, second: 5 },
    ]);
    expect(periodTotals(daily)).toEqual({ sold: 10, received: 25 });
    expect(periodTotals([])).toEqual({ sold: 0, received: 0 });
    expect(sellerBars([{ sku: "A-1", name: "Apple", sold: 4 }])).toEqual([{ label: "Apple", value: 4, detail: "A-1" }]);
    expect(toneOf(0, "bad")).toBeUndefined();
    expect(toneOf(2, "warn")).toBe("warn");
  });
});

// ---------- The shared formatting ----------

describe("the widgets' shared formatting", () => {
  it("writes money whole, with separators, in the company's currency, never converted", () => {
    expect(money(12500)).toBe("PKR 12,500");
    expect(money(1234.6, "USD")).toBe("USD 1,235");
    expect(money(0, "JPY")).toBe("JPY 0");
    expect(quantity(1250, "kg")).toBe("1,250 kg");
    expect(plural(1, "order")).toBe("1 order");
    expect(plural(0, "order")).toBe("0 orders");
    expect(plural(1200, "unit")).toBe("1,200 units");
  });

  it("labels days and leaves anything else as it came", () => {
    expect(dayLabel("2026-12-05")).toBe("5 Dec");
    expect(dayLabel("2026-01-31")).toBe("31 Jan");
    expect(dayLabel("2026-13-01")).toBe("2026-13-01");
    expect(dayLabel("yesterday")).toBe("yesterday");
  });

  it("rounds the axis up and shortens numbers", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(-5)).toBe(1);
    expect(niceMax(Number.NaN)).toBe(1);
    expect(niceMax(1)).toBe(1);
    expect(niceMax(10)).toBe(10);
    expect(niceMax(730)).toBe(1000);
    expect(niceMax(1800)).toBe(2000);
    expect(niceMax(2100)).toBe(2500);
    expect(niceMax(4000)).toBe(5000);
    expect(shortNumber(950)).toBe("950");
    expect(shortNumber(12500)).toBe("12.5K");
    expect(shortNumber(3_000_000)).toBe("3M");
    expect(shortNumber(3_200_000)).toBe("3.2M");
    expect(shortNumber(-12500)).toBe("-12.5K");
  });

  type Row = { sku: string; name: string; on_hand: number };
  const rows: Row[] = [
    { sku: "RICE-10KG", name: "Bilal's rice", on_hand: 2 },
    { sku: "RICE-5KG", name: "ayesha's rice", on_hand: 10 },
    { sku: "OIL-1L", name: "Zara oil", on_hand: 5 },
  ];

  it("sorts numbers by value, not as text", () => {
    expect(sortRows(rows, (r) => r.on_hand, false).map((r) => r.on_hand)).toEqual([2, 5, 10]);
    expect(sortRows(rows, (r) => r.on_hand, true).map((r) => r.on_hand)).toEqual([10, 5, 2]);
  });

  it("sorts text without regard to case, digits in numeric order, and leaves the input alone", () => {
    expect(sortRows(rows, (r) => r.name, false).map((r) => r.name)).toEqual(["ayesha's rice", "Bilal's rice", "Zara oil"]);
    expect(sortRows(rows, (r) => r.name, true).map((r) => r.name)).toEqual(["Zara oil", "Bilal's rice", "ayesha's rice"]);
    expect(sortRows(rows, (r) => r.sku, false).map((r) => r.sku)).toEqual(["OIL-1L", "RICE-5KG", "RICE-10KG"]);
    expect(rows.map((r) => r.sku)).toEqual(["RICE-10KG", "RICE-5KG", "OIL-1L"]);
  });
});

// ---------- Descriptions that let the model pick the right widget ----------

describe("tool descriptions point the model to the right widget", () => {
  // For each widget-linked tool: what its description must say it shows, and the tools it sends the model to for
  // the neighbouring kind of request.
  const expectations: [tool: string, shows: RegExp, pointsTo: string[]][] = [
    ["show_stock", /interactive stock table/, ["show_inventory_dashboard", "open_reorder_form"]],
    ["open_reorder_form", /interactive reorder form/, []],
    ["create_purchase_order", /purchase-order card/, ["approve_purchase_order"]],
    ["get_purchase_order", /purchase order as a card/, ["list_purchase_orders"]],
    ["approve_purchase_order", /purchase-order card/, []],
    ["receive_purchase_order", /purchase-order card/, []],
    ["cancel_purchase_order", /purchase-order card/, []],
    ["show_inventory_dashboard", /inventory dashboard/, []],
    ["get_my_plan", /plan.*usage|widget/s, []],
  ];

  it.each(expectations)("%s says what it shows and where to go instead", async (name, shows, pointsTo) => {
    const description = (await toolList()).get(name)!.description!;
    expect(description).toMatch(shows);
    for (const other of pointsTo) expect(description, `${name} should mention ${other}`).toContain(other);
  });

  it("names each widget's tools in the widget's own description", () => {
    expect(WIDGETS.stockTable.description).toContain("show_stock");
    expect(WIDGETS.reorderForm.description).toContain("open_reorder_form");
    expect(WIDGETS.poCard.description).toContain("create_purchase_order");
    expect(WIDGETS.poCard.description).toContain("get_purchase_order");
    expect(WIDGETS.dashboard.description).toContain("show_inventory_dashboard");
    expect(WIDGETS.myPlan.description).toContain("get_my_plan");
  });
});
