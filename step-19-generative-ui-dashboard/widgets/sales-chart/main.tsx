// SalesChart widget, linked to the get_sales_summary tool (src/server.ts).
//
// A bar chart drawn as plain SVG in React, with no chart library: the bundle stays
// small and nothing is loaded from outside the iframe. Step 19: the chart parts come from
// the widget library (widgets/shared/components.tsx), which the dashboard uses too. Months are vertical bars in
// time order; products and customers are horizontal bars, highest revenue first,
// because their names are long. Every bar has a tooltip, and the same numbers sit
// in a table under "Show the numbers" for screen readers and for copying.
import { BarList, ColumnChart, NumbersTable } from "../shared/components";
import { Frame, mount, pkr, useWidget } from "../shared/widget";
import { toBars, type SalesSummary } from "./chart";
import "./sales-chart.css";

function SalesChart() {
  const state = useWidget<SalesSummary>("SalesChart");
  const summary = state.data;
  const bars = summary ? toBars(summary) : [];
  const period = summary && (summary.from || summary.to) ? ` · ${summary.from ?? "start"} to ${summary.to ?? "today"}` : "";

  return (
    <Frame title={summary?.title ?? "Sales"} state={state}>
      {summary && (
        <>
          <p className="totals">
            <strong>{pkr(summary.total.revenue)}</strong> from {summary.total.orders} order{summary.total.orders === 1 ? "" : "s"}
            <span className="note">{period}</span>
          </p>
          {bars.length === 0 ? (
            <p className="note">No sales in this period.</p>
          ) : summary.group_by === "month" ? (
            <ColumnChart label={`Revenue by month, ${bars.length} months`} bars={bars} />
          ) : (
            <BarList label={summary.title} bars={bars} />
          )}
          <NumbersTable heading={summary.group_by[0]!.toUpperCase() + summary.group_by.slice(1)} bars={bars} />
        </>
      )}
    </Frame>
  );
}

mount(<SalesChart />);
