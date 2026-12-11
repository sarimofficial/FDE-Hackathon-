// The stock table, shown by show_stock (src/server.ts): the company's products with stock on hand, the reorder point,
// the value at cost and a status badge (in stock, low, out). The person can sort by any column, look at only the
// items to reorder or only those that are out, and search, all inside the widget with no new tool call.
//
// "Reorder these" sends a chat message (app.sendMessage, a standard MCP Apps call) asking the assistant to open the
// reorder form. The widget never orders anything itself: the order is made, and checked, by the server's tools.
import { useState } from "react";
import { DataTable, StatusBadge } from "../shared/components";
import { money, plural, quantity } from "../shared/format";
import { Frame, mount, useWidget } from "../shared/widget";
import { filterRows, REORDER_MESSAGE, STATUS_TEXT, STATUS_TONE, stockValue, type StockTable, type View } from "./stock";
import "./stock-table.css";

function StockTableWidget() {
  const state = useWidget<StockTable>("StockTable");
  const [view, setView] = useState<View>("all");
  const [search, setSearch] = useState("");
  const [asked, setAsked] = useState<"no" | "sent" | "failed">("no");
  const data = state.data;
  if (!data) return <Frame title="Stock" state={state} />;

  const rows = filterRows(data.rows, view, search);
  const toReorder = data.counts.low + data.counts.out;
  const views: { id: View; text: string; count: number }[] = [
    { id: "all", text: "All", count: data.rows.length },
    { id: "low", text: "To reorder", count: toReorder },
    { id: "out", text: "Out of stock", count: data.counts.out },
  ];

  async function askToReorder() {
    if (!state.app) return;
    try {
      await state.app.sendMessage({ role: "user", content: [{ type: "text", text: REORDER_MESSAGE }] });
      setAsked("sent");
    } catch {
      setAsked("failed");
    }
  }

  return (
    <Frame title="Stock" state={state}>
      <div className="toolbar">
        <div className="views" role="group" aria-label="Show">
          {views.map((v) => (
            <button key={v.id} type="button" className={view === v.id ? "chip active" : "chip"} aria-pressed={view === v.id} onClick={() => setView(v.id)}>
              {v.text} ({v.count})
            </button>
          ))}
        </div>
        <input type="search" placeholder="Search name, SKU or category" aria-label="Search products" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>

      {rows.length === 0 ? (
        <p className="note">{data.rows.length === 0 ? "No products match." : "Nothing matches this view."}</p>
      ) : (
        <DataTable
          label="Stock levels"
          rows={rows}
          rowKey={(row) => row.sku}
          rowClass={(row) => (row.status === "ok" ? undefined : `row-${row.status}`)}
          columns={[
            { label: "SKU", value: (row) => row.sku, sortValue: (row) => row.sku },
            {
              label: "Product",
              value: (row) => (
                <>
                  {row.name} <span className="muted small">· {row.category}</span>
                </>
              ),
              sortValue: (row) => row.name,
            },
            { label: "On hand", value: (row) => quantity(row.on_hand, row.unit), numeric: true, sortValue: (row) => row.on_hand },
            { label: "Reorder at", value: (row) => row.reorder_point.toLocaleString("en-US"), numeric: true, sortValue: (row) => row.reorder_point },
            { label: "Unit cost", value: (row) => money(row.unit_cost, data.currency), numeric: true, sortValue: (row) => row.unit_cost },
            { label: "Value", value: (row) => money(row.stock_value, data.currency), numeric: true, sortValue: (row) => row.stock_value },
            { label: "Supplier", value: (row) => row.supplier ?? "—", sortValue: (row) => row.supplier ?? "" },
            {
              label: "Status",
              value: (row) => <StatusBadge text={STATUS_TEXT[row.status]} tone={STATUS_TONE[row.status]} />,
              sortValue: (row) => ({ out: 0, low: 1, ok: 2 })[row.status],
            },
          ]}
        />
      )}

      <p className="note">
        {plural(rows.length, "product")} shown, worth {money(stockValue(rows), data.currency)} at cost.
        {data.truncated && " More products match: ask for a narrower search."}
      </p>
      {toReorder > 0 && (
        <div className="reorder">
          <button type="button" className="primary" onClick={askToReorder} disabled={!state.app || asked === "sent"}>
            Reorder these ({toReorder})
          </button>
          {asked === "sent" && <span className="note success" role="status">Asked the assistant to open the reorder form.</span>}
          {asked === "failed" && (
            <span className="note error" role="alert">
              This chat app did not take the message. Ask: "{REORDER_MESSAGE}"
            </span>
          )}
        </div>
      )}
    </Frame>
  );
}

mount(<StockTableWidget />);
