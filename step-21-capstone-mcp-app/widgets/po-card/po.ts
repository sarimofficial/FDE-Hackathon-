// The purchase-order card's own logic, kept apart from React so vitest can test it. The reorder form uses the same
// types for the order it just placed.
import type { Tone } from "../shared/format";

export type PoStatus = "submitted" | "approved" | "received" | "cancelled";

export interface PoLine {
  line_no: number;
  sku: string;
  name: string;
  unit: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

// One purchase order, as create_purchase_order and get_purchase_order return it (src/server.ts, PoCard).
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

export interface PoCardData {
  purchase_order: PurchaseOrder;
  currency: string;
  can_approve: boolean;
  next_step: string;
}

export const PO_STATUS_TEXT: Record<PoStatus, string> = {
  submitted: "Waiting for approval",
  approved: "Approved, on its way",
  received: "Received",
  cancelled: "Cancelled",
};
export const PO_STATUS_TONE: Record<PoStatus, Tone> = { submitted: "warn", approved: "info", received: "ok", cancelled: "muted" };

// What the card offers. A manager may approve and cancel; anyone may record the delivery of an approved order.
// The server checks the role and the status again either way.
export function actionsFor(status: PoStatus, canApprove: boolean): { approve: boolean; receive: boolean; cancel: boolean } {
  return {
    approve: status === "submitted" && canApprove,
    receive: status === "approved",
    cancel: (status === "submitted" || status === "approved") && canApprove,
  };
}

// The order's history, oldest first, then when it is expected (approved orders only).
export function timeline(po: PurchaseOrder): { label: string; at: string }[] {
  const steps = [{ label: "Created", at: po.created_at }];
  if (po.approved_at) steps.push({ label: "Approved", at: po.approved_at });
  if (po.received_at) steps.push({ label: "Received", at: po.received_at });
  if (po.cancelled_at) steps.push({ label: "Cancelled", at: po.cancelled_at });
  if (po.status === "approved" && po.expected_by) steps.push({ label: "Expected by", at: po.expected_by });
  return steps;
}

export const totalUnits = (po: PurchaseOrder) => po.lines.reduce((sum, line) => sum + line.quantity, 0);

// The chat messages the card sends for a manager's decisions. The assistant then calls the tool, and the server asks
// the manager to type APPROVE or CANCEL in the chat app's own form: the card never confirms anything itself.
export const approveMessage = (poNo: string) => `Approve purchase order ${poNo}.`;
export const cancelMessage = (poNo: string) => `Cancel purchase order ${poNo}.`;
