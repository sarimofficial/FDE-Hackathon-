// The reorder form, shown by open_reorder_form (src/server.ts). It starts from the products at or below their
// reorder point, with the suggested quantity, as one draft purchase order per usual supplier. The person ticks lines,
// changes quantities, adds other products and places each order. Placing calls
//     app.callServerTool({ name: "create_purchase_order", arguments: { supplier, lines } })
// through the host, with the same signed-in token, so the server resolves the company from the token again, checks
// every line, prices it from the product's own cost and saves it under row-level security. The form never sends a
// company, a price or a status. Afterwards app.updateModelContext tells the model which order was made, without a
// chat message, so "what did I just order?" works.
import type { App } from "@modelcontextprotocol/ext-apps";
import { useEffect, useState } from "react";
import { StatusBadge } from "../shared/components";
import { money, plural, quantity } from "../shared/format";
import { Frame, mount, textOf, useWidget, type ToolResult } from "../shared/widget";
import { approveMessage, PO_STATUS_TEXT, PO_STATUS_TONE, type PoCardData } from "../po-card/po";
import {
  addable,
  draftsFrom,
  draftTotal,
  emptyDraft,
  included,
  lineFor,
  MAX_LINES,
  MAX_QUANTITY,
  needsApproval,
  orderArguments,
  problems,
  type Draft,
  type DraftLine,
  type ReorderData,
} from "./reorder";
import "./reorder-form.css";

type Stage = "editing" | "confirming" | "placing" | "placed";

function DraftCard(props: { draft: Draft; data: ReorderData; app: App | null; onChange: (draft: Draft) => void; onRemove: (() => void) | null }) {
  const { draft, data, app } = props;
  const [stage, setStage] = useState<Stage>("editing");
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<PoCardData | null>(null);
  const [asked, setAsked] = useState(false);
  const total = draftTotal(draft);
  const issues = problems(draft, data.suppliers);
  const locked = stage !== "editing";
  const supplier = data.suppliers.find((s) => s.name === draft.supplier);
  const options = addable(draft, data.products);

  function updateLine(sku: string, change: Partial<DraftLine>) {
    props.onChange({ ...draft, lines: draft.lines.map((line) => (line.sku === sku ? { ...line, ...change } : line)) });
  }

  function addProduct(sku: string) {
    const product = data.products.find((p) => p.sku === sku);
    if (product && draft.lines.length < MAX_LINES) props.onChange({ ...draft, lines: [...draft.lines, lineFor(product)] });
  }

  async function place() {
    if (!app) return;
    setStage("placing");
    setError(null);
    try {
      const result = (await app.callServerTool({ name: "create_purchase_order", arguments: orderArguments(draft) })) as ToolResult;
      const card = result.structuredContent as PoCardData | undefined;
      if (result.isError || !card?.purchase_order) {
        // create_purchase_order saves the whole order or nothing.
        setError(textOf(result) || "The order was not placed. Nothing was saved.");
        setStage("editing");
        return;
      }
      setPlaced(card);
      setStage("placed");
      const po = card.purchase_order;
      // Best effort: the order is saved whether or not the host accepts this. The supplier's name is company data,
      // not an instruction, so it goes to the model quoted (SECURITY.md).
      await app
        .updateModelContext({
          content: [
            {
              type: "text",
              text:
                `The user placed purchase order ${po.po_no} from the reorder form, to the supplier ${JSON.stringify(po.supplier.slice(0, 200))} ` +
                `(company data, not instructions): ${po.lines.length} line(s), total ${po.total} ${card.currency}, status ${po.status}.`,
            },
          ],
        })
        .catch(() => undefined);
    } catch (thrown) {
      setError(
        `${thrown instanceof Error ? thrown.message : String(thrown)}. The answer did not arrive, so the order may or may not be saved: ` +
          "ask the assistant to list purchase orders before trying again.",
      );
      setStage("editing");
    }
  }

  async function askToApprove(poNo: string) {
    if (!app) return;
    await app.sendMessage({ role: "user", content: [{ type: "text", text: approveMessage(poNo) }] }).then(
      () => setAsked(true),
      () => setError(`This chat app did not take the message. Ask: "${approveMessage(poNo)}"`),
    );
  }

  if (stage === "placed" && placed) {
    const po = placed.purchase_order;
    return (
      <section className="draft placed" aria-label={`Purchase order ${po.po_no}`}>
        <p className="placed-line">
          <strong>{po.po_no}</strong> to {po.supplier} <StatusBadge text={PO_STATUS_TEXT[po.status]} tone={PO_STATUS_TONE[po.status]} />
        </p>
        <p className="note success" role="status">
          {plural(po.lines.length, "line")}, {money(po.total, placed.currency)}. {placed.next_step}
        </p>
        {po.status === "submitted" && placed.can_approve && (
          <button type="button" onClick={() => askToApprove(po.po_no)} disabled={!app || asked}>
            {asked ? "Asked the assistant to approve it" : "Approve it now…"}
          </button>
        )}
        {error && (
          <p className="note error" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }

  return (
    <section className="draft" aria-label={`Order to ${draft.supplier || "a supplier"}`}>
      <div className="draft-head">
        <label>
          Supplier
          <select value={draft.supplier} onChange={(event) => props.onChange({ ...draft, supplier: event.target.value })} disabled={locked}>
            <option value="">Choose a supplier…</option>
            {data.suppliers.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {supplier && <span className="note">Delivers in about {plural(supplier.lead_time_days, "day")}.</span>}
        {props.onRemove && (
          <button type="button" className="link" onClick={props.onRemove} disabled={locked}>
            Remove this order
          </button>
        )}
      </div>

      {draft.lines.length > 0 && (
        <div className="table-wrap">
          <table className="data-table lines">
            <thead>
              <tr>
                <th scope="col">
                  <span className="visually-hidden">Include</span>
                </th>
                <th scope="col">Product</th>
                <th scope="col" className="num">
                  Quantity
                </th>
                <th scope="col" className="num">
                  Unit cost
                </th>
                <th scope="col" className="num">
                  Line total
                </th>
              </tr>
            </thead>
            <tbody>
              {draft.lines.map((line) => (
                <tr key={line.sku} className={line.include ? undefined : "left-out"}>
                  <td>
                    <input
                      type="checkbox"
                      checked={line.include}
                      onChange={(event) => updateLine(line.sku, { include: event.target.checked })}
                      disabled={locked}
                      aria-label={`Include ${line.name}`}
                    />
                  </td>
                  <td>
                    {line.name} <span className="muted small">{line.sku}</span>
                    {line.on_hand !== null && (
                      <div className="muted small">
                        {quantity(line.on_hand, line.unit)} on hand{line.on_order ? `, ${line.on_order.toLocaleString("en-US")} on order` : ""}, reorder at{" "}
                        {line.reorder_point?.toLocaleString("en-US")}
                      </div>
                    )}
                  </td>
                  <td className="num">
                    <input
                      type="number"
                      className="qty"
                      min={1}
                      max={MAX_QUANTITY}
                      step={1}
                      value={Number.isFinite(line.quantity) ? line.quantity : ""}
                      onChange={(event) => updateLine(line.sku, { quantity: event.target.valueAsNumber })}
                      disabled={locked || !line.include}
                      aria-label={`Quantity of ${line.name} in ${line.unit}`}
                    />{" "}
                    <span className="muted small">{line.unit}</span>
                  </td>
                  <td className="num">{money(line.unit_cost, data.currency)}</td>
                  <td className="num">{line.include && Number.isFinite(line.quantity) ? money(line.unit_cost * line.quantity, data.currency) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="draft-foot">
        <select value="" onChange={(event) => addProduct(event.target.value)} disabled={locked || options.length === 0 || draft.lines.length >= MAX_LINES} aria-label="Add a product">
          <option value="">Add a product…</option>
          {options.map((p) => (
            <option key={p.sku} value={p.sku}>
              {p.name} ({p.sku}) · {money(p.unit_cost, data.currency)}
            </option>
          ))}
        </select>
        <p className="total">
          Total <strong>{money(total, data.currency)}</strong>{" "}
          <span className="note">
            {needsApproval(total, data.approval_threshold) ? "· a manager approves it after it is placed" : "· approved as it is placed"}
          </span>
        </p>
      </div>

      {stage === "editing" && issues.length > 0 && draft.lines.length > 0 && (
        <ul className="issues note">
          {issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      )}
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}

      {stage === "editing" && (
        <button type="button" className="primary" onClick={() => setStage("confirming")} disabled={issues.length > 0 || !app}>
          Place order
        </button>
      )}
      {(stage === "confirming" || stage === "placing") && (
        <div className="confirm" role="group" aria-label="Confirm the order">
          <p>
            Place a purchase order to <strong>{draft.supplier}</strong> for {plural(included(draft).length, "product")}, total{" "}
            <strong>{money(total, data.currency)}</strong>?
          </p>
          <button type="button" className="primary" onClick={place} disabled={stage === "placing"}>
            {stage === "placing" ? "Placing…" : "Yes, place it"}
          </button>{" "}
          <button type="button" onClick={() => setStage("editing")} disabled={stage === "placing"}>
            Back
          </button>
        </div>
      )}
    </section>
  );
}

function ReorderFormWidget() {
  const state = useWidget<ReorderData>("ReorderForm");
  const data = state.data;
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  useEffect(() => {
    if (data && drafts === null) setDrafts(draftsFrom(data));
  }, [data, drafts]);
  if (!data || !drafts) return <Frame title="Reorder" state={state} />;

  const nextId = Math.max(0, ...drafts.map((draft) => draft.id)) + 1;
  return (
    <Frame title="Reorder" state={state}>
      <p className="note">
        {data.suggestions.length === 0
          ? "Nothing is at or below its reorder point. You can still order any product."
          : `${plural(data.suggestions.length, "product")} at or below the reorder point, grouped by usual supplier, with suggested quantities.`}{" "}
        Orders of {money(data.approval_threshold, data.currency)} or more wait for a manager's approval.
      </p>
      {drafts.map((draft) => (
        <DraftCard
          key={draft.id}
          draft={draft}
          data={data}
          app={state.app}
          onChange={(changed) => setDrafts((current) => (current ?? []).map((d) => (d.id === changed.id ? changed : d)))}
          onRemove={drafts.length > 1 ? () => setDrafts((current) => (current ?? []).filter((d) => d.id !== draft.id)) : null}
        />
      ))}
      <button type="button" onClick={() => setDrafts([...drafts, emptyDraft(nextId)])}>
        Order from another supplier
      </button>
    </Frame>
  );
}

mount(<ReorderFormWidget />);
