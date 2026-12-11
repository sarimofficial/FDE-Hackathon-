// The purchase-order card, shown by create_purchase_order, get_purchase_order and the approve, receive and cancel
// tools (src/server.ts): one order with its status, lines, total, dates and what happens next.
//
// Recording a delivery happens here: once the person says everything arrived, the card calls receive_purchase_order
// back through the host (app.callServerTool, with the same signed-in token) and shows its answer, the same card, now
// received. Approving and cancelling are a manager's decisions, confirmed by typing a word in the chat app's own form
// (elicitation, src/confirm.ts). So those buttons only send a chat message asking the assistant to do it, and the
// server then asks for the word. The card shows them to managers only, and the server checks the role again anyway.
import { useState } from "react";
import { DataTable, StatusBadge } from "../shared/components";
import { money, plural, quantity } from "../shared/format";
import { Frame, mount, textOf, useWidget, type ToolResult } from "../shared/widget";
import { actionsFor, approveMessage, cancelMessage, PO_STATUS_TEXT, PO_STATUS_TONE, timeline, totalUnits, type PoCardData } from "./po";
import "./po-card.css";

type Receiving = "idle" | "confirming" | "saving";

function PoCardWidget() {
  const state = useWidget<PoCardData>("PurchaseOrderCard");
  const [receiving, setReceiving] = useState<Receiving>("idle");
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const data = state.data;
  if (!data) return <Frame title="Purchase order" state={state} />;

  const po = data.purchase_order;
  const actions = actionsFor(po.status, data.can_approve);

  async function receive() {
    if (!state.app) return;
    setReceiving("saving");
    setError(null);
    try {
      const result = (await state.app.callServerTool({ name: "receive_purchase_order", arguments: { po_no: po.po_no } })) as ToolResult;
      if (result.isError || !result.structuredContent) {
        setError(textOf(result) || "The delivery was not recorded. Nothing changed.");
      } else {
        state.replace(result);
        await state.app
          .updateModelContext({
            content: [{ type: "text", text: `The user recorded the delivery of purchase order ${po.po_no} from its card: its lines were added to stock.` }],
          })
          .catch(() => undefined);
      }
    } catch (thrown) {
      setError(`${thrown instanceof Error ? thrown.message : String(thrown)}. Ask the assistant to show ${po.po_no} to see whether it was recorded.`);
    } finally {
      setReceiving("idle");
    }
  }

  async function ask(message: string) {
    if (!state.app) return;
    try {
      await state.app.sendMessage({ role: "user", content: [{ type: "text", text: message }] });
      setAsked(message);
    } catch {
      setError(`This chat app did not take the message. Ask: "${message}"`);
    }
  }

  return (
    <Frame title={`Purchase order ${po.po_no}`} state={state}>
      <p className="po-head">
        <StatusBadge text={PO_STATUS_TEXT[po.status]} tone={PO_STATUS_TONE[po.status]} />
        <span>
          to <strong>{po.supplier}</strong>
        </span>
        <span className="muted small">
          {po.payment_terms} · delivers in about {plural(po.lead_time_days, "day")}
          {po.supplier_email ? ` · ${po.supplier_email}` : ""}
        </span>
      </p>
      {po.note && <p className="note">Note: {po.note}</p>}

      <DataTable
        label={`Lines of ${po.po_no}`}
        rows={po.lines}
        rowKey={(line) => String(line.line_no)}
        columns={[
          { label: "#", value: (line) => line.line_no, numeric: true },
          { label: "SKU", value: (line) => line.sku },
          { label: "Product", value: (line) => line.name },
          { label: "Quantity", value: (line) => quantity(line.quantity, line.unit), numeric: true },
          { label: "Unit cost", value: (line) => money(line.unit_cost, data.currency), numeric: true },
          { label: "Total", value: (line) => money(line.line_total, data.currency), numeric: true },
        ]}
      />
      <p className="po-total">
        {plural(totalUnits(po), "unit")} on {plural(po.lines.length, "line")} · Total <strong>{money(po.total, data.currency)}</strong>
      </p>

      <ol className="timeline" aria-label="History">
        {timeline(po).map((step) => (
          <li key={step.label}>
            <span className="muted">{step.label}</span> {step.at}
          </li>
        ))}
      </ol>
      <p className="note">{data.next_step}</p>

      {receiving !== "idle" && (
        <div className="confirm" role="group" aria-label="Confirm the delivery">
          <p>
            Did all {plural(totalUnits(po), "unit")} on {plural(po.lines.length, "line")} arrive? They are added to stock.
          </p>
          <button type="button" className="primary" onClick={receive} disabled={receiving === "saving"}>
            {receiving === "saving" ? "Recording…" : "Yes, everything arrived"}
          </button>{" "}
          <button type="button" onClick={() => setReceiving("idle")} disabled={receiving === "saving"}>
            Not yet
          </button>
        </div>
      )}
      {receiving === "idle" && (actions.receive || actions.approve || actions.cancel) && (
        <div className="actions">
          {actions.receive && (
            <button type="button" className="primary" onClick={() => setReceiving("confirming")} disabled={!state.app}>
              Record the delivery
            </button>
          )}
          {actions.approve && (
            <button type="button" className="primary" onClick={() => ask(approveMessage(po.po_no))} disabled={!state.app || asked !== null}>
              Approve…
            </button>
          )}
          {actions.cancel && (
            <button type="button" onClick={() => ask(cancelMessage(po.po_no))} disabled={!state.app || asked !== null}>
              Cancel order…
            </button>
          )}
        </div>
      )}
      {asked && (
        <p className="note success" role="status">
          Asked the assistant: "{asked}" You will be asked to type the confirmation word.
        </p>
      )}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
    </Frame>
  );
}

mount(<PoCardWidget />);
