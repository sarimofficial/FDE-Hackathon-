// Dashboard widget, linked to the show_dashboard tool (src/server.ts, step 19).
//
// The model chose the panels for the user's question; the server filled them with the company's data. This widget
// only draws: each panel kind has one fixed component from the widget library (widgets/shared/components.tsx), so
// the screen is always built from reviewed parts (book lesson 20.10, "approved parts"). It calls no tool and holds
// no data of its own. Unknown kinds are skipped with a note.
import { BarList, ColumnChart, DataTable, KpiCard, NumbersTable } from "../shared/components";
import { Frame, money, mount, useWidget } from "../shared/widget";
import { KNOWN_KINDS, kpiCards, rankingBars, trendBars, type Dashboard, type Panel } from "./dashboard";
import "./dashboard.css";

function DashboardWidget() {
  const state = useWidget<Dashboard>("Dashboard");
  const dashboard = state.data;
  return (
    <Frame title={dashboard?.title ?? "Sales dashboard"} state={state}>
      {dashboard && (
        <>
          <p className="note period">
            {dashboard.from} to {dashboard.to} · amounts in {dashboard.currency}
          </p>
          <div className="panels">
            {dashboard.panels.map((panel, index) => (
              <section key={`${panel.kind}-${index}`} className={`panel panel-${panel.kind}`} aria-label={panel.title}>
                <h2>{panel.title}</h2>
                {KNOWN_KINDS.has(panel.kind) ? <PanelBody panel={panel} dashboard={dashboard} /> : <p className="note">This panel cannot be shown here.</p>}
              </section>
            ))}
          </div>
        </>
      )}
    </Frame>
  );
}

function PanelBody({ panel, dashboard }: { panel: Panel; dashboard: Dashboard }) {
  const currency = dashboard.currency;
  switch (panel.kind) {
    case "kpis":
      return (
        <div className="kpis">
          {kpiCards(panel, currency).map((card) => (
            <KpiCard key={card.label} {...card} beforeLabel={`${panel.previous_from} to ${panel.previous_to}`} />
          ))}
          <p className="note small">Change against {panel.previous_from} to {panel.previous_to}.</p>
        </div>
      );
    case "trend": {
      const { bars, estimates } = trendBars(panel);
      if (bars.length === 0) return <p className="note">No sales in this period.</p>;
      return (
        <>
          <ColumnChart label={panel.title} bars={bars} estimates={estimates} currency={currency} />
          {estimates.length > 0 && <p className="note small">Dashed bars are an estimate, not sales.</p>}
          {panel.forecast_note && <p className="note small">{panel.forecast_note}</p>}
          <NumbersTable heading="Month" bars={bars} estimates={estimates} currency={currency} />
        </>
      );
    }
    case "ranking": {
      const bars = rankingBars(panel);
      return bars.length === 0 ? <p className="note">No sales in this period.</p> : <BarList label={panel.title} bars={bars} currency={currency} />;
    }
    case "orders":
      return panel.orders.length === 0 ? (
        <p className="note">No orders in this period.</p>
      ) : (
        <DataTable
          label={panel.title}
          rows={panel.orders}
          rowKey={(row) => String(row.order_no)}
          columns={[
            { label: "Order", value: (row) => String(row.order_no) },
            { label: "Date", value: (row) => String(row.order_date) },
            { label: "Customer", value: (row) => String(row.customer) },
            { label: "Total", value: (row) => money(Number(row.total ?? 0), currency), numeric: true },
          ]}
        />
      );
    case "quiet_customers":
      return panel.customers.length === 0 ? (
        <p className="note">No customers have ordered yet.</p>
      ) : (
        <DataTable
          label={panel.title}
          rows={panel.customers}
          rowKey={(row, index) => `${String(row.customer)}-${index}`}
          columns={[
            { label: "Customer", value: (row) => String(row.customer) },
            { label: "City", value: (row) => String(row.city ?? "") },
            { label: "Last order", value: (row) => String(row.last_order) },
            { label: "Days", value: (row) => String(row.days_since_last_order), numeric: true },
          ]}
        />
      );
    case "draft":
      return panel.draft === null ? (
        <p className="note">You have no draft order. Ask to add something to a draft to start one.</p>
      ) : (
        <>
          <p className="note">For {panel.draft.customer_email ?? "no customer yet"} · {panel.draft.order_date ?? "today"}</p>
          {panel.draft.items.length === 0 ? (
            <p className="note">No lines yet.</p>
          ) : (
            <DataTable
              label={panel.title}
              rows={panel.draft.items}
              rowKey={(row) => row.product}
              columns={[
                { label: "Product", value: (row) => row.product },
                { label: "Quantity", value: (row) => String(row.quantity), numeric: true },
              ]}
            />
          )}
        </>
      );
    case "imports":
      return panel.latest === null ? (
        <p className="note">You have not imported any orders yet.</p>
      ) : (
        <p className="status-line">
          <span className={`badge ${panel.latest.finished ? "done" : "busy"}`}>{panel.latest.status}</span> {panel.latest.rows_created} of {panel.latest.total_rows} rows
          imported, {panel.latest.rows_failed} failed{panel.latest.rows_waiting > 0 ? `, ${panel.latest.rows_waiting} waiting` : ""} · started {panel.latest.started_at.slice(0, 10)}
        </p>
      );
    case "reports":
      return panel.latest === null ? (
        <p className="note">You have not started a sales report yet.</p>
      ) : (
        <p className="status-line">
          <span className={`badge ${panel.latest.finished ? "done" : "busy"}`}>{panel.latest.status}</span> Report for {panel.latest.period}
          {panel.latest.totals ? ` · ${money(panel.latest.totals.revenue, currency)} from ${panel.latest.totals.orders} orders` : ""}
          {panel.latest.stopped_reason ? ` · ${panel.latest.stopped_reason}` : ""}
        </p>
      );
  }
}

mount(<DashboardWidget />);
