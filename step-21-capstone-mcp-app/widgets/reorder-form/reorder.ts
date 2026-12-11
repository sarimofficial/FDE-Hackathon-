// The reorder form's own logic, kept apart from React so vitest can test it.

// What open_reorder_form returns (its outputSchema in src/server.ts).
export interface Suggestion {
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
export interface ProductOption {
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
  supplier: string | null;
}
export interface SupplierOption {
  name: string;
  lead_time_days: number;
}
export interface ReorderData {
  currency: string;
  approval_threshold: number;
  can_approve: boolean;
  suggestions: Suggestion[];
  products: ProductOption[];
  suppliers: SupplierOption[];
}

// One line of a draft order. include is its checkbox, so a suggested line can be left out without losing it.
// on_hand, on_order and reorder_point are known for suggested lines only (shown as a reminder of why it is suggested).
export interface DraftLine {
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
  quantity: number;
  include: boolean;
  on_hand: number | null;
  on_order: number | null;
  reorder_point: number | null;
}

// One purchase order being prepared, to one supplier ("" until the person picks one).
export interface Draft {
  id: number;
  supplier: string;
  lines: DraftLine[];
}

export const MAX_LINES = 50; // create_purchase_order's limit
export const MAX_QUANTITY = 100_000;

export const emptyDraft = (id: number): Draft => ({ id, supplier: "", lines: [] });

// One draft per usual supplier, in the order the server sent the suggestions (most urgent first). Products with no
// usual supplier share one draft whose supplier the person picks. With nothing to reorder, one empty draft.
export function draftsFrom(data: ReorderData): Draft[] {
  const groups = new Map<string, DraftLine[]>();
  for (const s of data.suggestions) {
    const key = s.supplier ?? "";
    const lines = groups.get(key) ?? [];
    lines.push({
      sku: s.sku,
      name: s.name,
      unit: s.unit,
      unit_cost: s.unit_cost,
      quantity: s.suggested_qty,
      include: true,
      on_hand: s.on_hand,
      on_order: s.on_order,
      reorder_point: s.reorder_point,
    });
    groups.set(key, lines);
  }
  const drafts = [...groups].map(([supplier, lines], index) => ({ id: index + 1, supplier, lines }));
  return drafts.length > 0 ? drafts : [emptyDraft(1)];
}

export function lineFor(product: ProductOption, quantity = 1): DraftLine {
  return { ...product, quantity, include: true, on_hand: null, on_order: null, reorder_point: null };
}

export const included = (draft: Draft) => draft.lines.filter((line) => line.include);

export function draftTotal(draft: Draft): number {
  return included(draft).reduce((sum, line) => sum + line.unit_cost * (Number.isFinite(line.quantity) ? line.quantity : 0), 0);
}

// At or above the company's threshold, a manager approves the order after it is placed. create_purchase_order
// decides; the form only says so in advance.
export const needsApproval = (total: number, threshold: number) => total >= threshold;

// What is wrong with a draft before it is sent. The server checks everything again.
export function problems(draft: Draft, suppliers: readonly SupplierOption[]): string[] {
  const issues: string[] = [];
  if (!draft.supplier) issues.push("Choose the supplier.");
  else if (!suppliers.some((supplier) => supplier.name === draft.supplier)) issues.push(`${draft.supplier} is not one of the company's suppliers.`);
  const lines = included(draft);
  if (lines.length === 0) issues.push("Tick at least one product.");
  if (lines.length > MAX_LINES) issues.push(`One order holds at most ${MAX_LINES} products.`);
  for (const line of lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY) {
      issues.push(`${line.sku}: the quantity must be a whole number from 1 to ${MAX_QUANTITY.toLocaleString("en-US")}.`);
    }
  }
  return issues;
}

// What the form sends to create_purchase_order: the supplier and the ticked lines. Never a company, a price or a
// status: the server takes the company from the sign-in, the cost from the product and decides the status itself.
export function orderArguments(draft: Draft): { supplier: string; lines: { sku: string; quantity: number }[] } {
  return { supplier: draft.supplier, lines: included(draft).map((line) => ({ sku: line.sku, quantity: line.quantity })) };
}

// The products the person can still add to a draft: every product not already on it, the draft's supplier's own first.
export function addable(draft: Draft, products: readonly ProductOption[]): ProductOption[] {
  const onDraft = new Set(draft.lines.map((line) => line.sku));
  const left = products.filter((product) => !onDraft.has(product.sku));
  return [...left.filter((product) => product.supplier === draft.supplier), ...left.filter((product) => product.supplier !== draft.supplier)];
}
