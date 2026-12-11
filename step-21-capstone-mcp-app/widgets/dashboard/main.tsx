// The inventory dashboard, shown by show_inventory_dashboard (src/server.ts): headline numbers, units sold and
// received per day, the top sellers and what is low or out of stock. The period buttons (7, 30 or 90 days) call the same tool
// back through the host (app.callServerTool) and show its new answer in place: the server counts everything, for the
// company in the sign-in, and the widget only draws it. "Reorder these" asks the assistant, as a chat message, to open
// the reorder form.
import { useState } from "react";
import { BarList, DataTable, NumbersTable, PairChart, StatCard, StatusBadge } from "../shared/components";
import { money, plural, quantity } from "../shared/format";
import { Frame, mount, textOf, useWidget, type ToolResult } from "../shared/widget";
import { REORDER_MESSAGE, STATUS_TEXT, STATUS_TONE } from "../stock-table/stock";
import { dailyPairs, PERIODS, periodTotals, sellerBars, toneOf, type Dashboard } from "./dashboard";
import "./dashboard.css";

const units = (value: number) => value.toLocaleString("en-US");

function DashboardWidget() {
  const state = useWidget<Dashboard>("InventoryDashboard");
  const [loading, setLoading] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const data = state.data;
  if (!data) return <Frame title="Inventory dashboard" state={state} />;

  const k = data.kpis;
  const totals = periodTotals(data.daily);

  async function showPeriod(days: number) {
    if (!state.app || !data || days === data.days) return;
    setLoading(days);
    setError(null);
    try {
      const result = (await state.app.callServerTool({ name: "show_inventory_dashboard", arguments: { days } })) as ToolResult;
      if (result.isError || !result.structuredContent) setError(textOf(result) || "The dashboard could not be loaded just now.");
      else state.replace(result);
    } catch (thrown) {
      setError(`${thrown instanceof Error ? thrown.message : String(thrown)}. Try again in a moment.`);
    } finally {
      setLoading(null);
    }
  }

  async function askToReorder() {
    if (!state.app) return;
    try {
      await state.app.sendMessage({ role: "user", content: [{ type: "text", text: REORDER_MESSAGE }] });
      setAsked(true);
    } catch {
      setError(`This chat app did not take the message. Ask: "${REORDER_MESSAGE}"`);
    }
  }

  return (
    <Frame title="Inventory dashboard" state={state}>
      <div className="kpis">
        <StatCard label="Products" value={units(k.products)} hint="active in the catalog" />
        <StatCard label="Stock value" value={money(k.stock_value, data.currency)} hint="at cost" />
        <StatCard label="Out of stock" value={units(k.out_of_stock)} tone={toneOf(k.out_of_stock, "bad")} />
        <StatCard label="Low stock" value={units(k.low)} hint="at or below reorder point" tone={toneOf(k.low, "warn")} />
        <StatCard label="Open purchase orders" value={units(k.open_pos)} hint={money(k.open_po_value, data.currency)} />
        <StatCard label="Waiting for approval" value={units(k.awaiting_approval)} tone={toneOf(k.awaiting_approval, "warn")} />
      </div>

      <section aria-label="Units per day">
        <div className="section-head">
          <h2>
            Last {data.days} days: {units(totals.sold)} sold, {units(totals.received)} received
          </h2>
          <div className="periods" role="group" aria-label="Period">
            {PERIODS.map((days) => (
              <button
                key={days}
                type="button"
                className={days === data.days ? "chip active" : "chip"}
                aria-pressed={days === data.days}
                onClick={() => showPeriod(days)}
                disabled={!state.app || loading !== null}
              >
                {loading === days ? "…" : `${days} days`}
              </button>
            ))}
          </div>
        </div>
        <PairChart label={`Units sold and received per day, last ${data.days} days`} days={dailyPairs(data.daily)} names={["Sold", "Received"]} format={units} />
        <NumbersTable
          heading="Day"
          columns={["Sold", "Received"]}
          rows={data.daily.map((day) => ({ label: day.day, values: [units(day.sold), units(day.received)] }))}
        />
      </section>

      <div className="two">
        <section aria-label="Top sellers">
          <h2>Top sellers</h2>
          {data.top_sellers.length === 0 ? (
            <p className="note">No sales recorded in this period.</p>
          ) : (
            <BarList label="Top sellers by units sold" bars={sellerBars(data.top_sellers)} format={(value) => `${units(value)} sold`} />
          )}
        </section>
        <section aria-label="Low and out of stock">
          <h2>Low and out of stock</h2>
          {data.reorder.length === 0 ? (
            <p className="note success">Nothing is at or below its reorder point.</p>
          ) : (
            <>
              <DataTable
                label="Products low or out of stock"
                rows={data.reorder}
                rowKey={(row) => row.sku}
                columns={[
                  { label: "Product", value: (row) => row.name },
                  { label: "On hand", value: (row) => quantity(row.on_hand, row.unit), numeric: true },
                  { label: "Status", value: (row) => <StatusBadge text={STATUS_TEXT[row.status]} tone={STATUS_TONE[row.status]} /> },
                ]}
              />
              <button type="button" className="primary reorder" onClick={askToReorder} disabled={!state.app || asked}>
                {asked ? "Asked the assistant to open the reorder form" : `Reorder these (${plural(data.reorder.length, "product")})`}
              </button>
            </>
          )}
        </section>
      </div>
      {error && (
        <p className="note error" role="alert">
          {error}
        </p>
      )}
    </Frame>
  );
}

mount(<DashboardWidget />);
