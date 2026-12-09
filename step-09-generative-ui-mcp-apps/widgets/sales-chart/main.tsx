// SalesChart widget, linked to the get_sales_summary tool (src/server.ts).
//
// A bar chart drawn as plain SVG in React, with no chart library: the bundle stays
// small and nothing is loaded from outside the iframe. Months are vertical bars in
// time order; products and customers are horizontal bars, highest revenue first,
// because their names are long. Every bar has a tooltip, and the same numbers sit
// in a table under "Show the numbers" for screen readers and for copying.
import { Frame, mount, pkr, useWidget } from "../shared/widget";
import { niceMax, shortPkr, toBars, type Bar, type SalesSummary } from "./chart";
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
            <ColumnChart bars={bars} />
          ) : (
            <BarList bars={bars} />
          )}
          {bars.length > 0 && (
            <details>
              <summary>Show the numbers</summary>
              <table>
                <thead>
                  <tr>
                    <th scope="col">{summary.group_by[0].toUpperCase() + summary.group_by.slice(1)}</th>
                    <th scope="col">Details</th>
                    <th scope="col" className="num">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {bars.map((bar) => (
                    <tr key={bar.label}>
                      <td>{bar.label}</td>
                      <td>{bar.detail}</td>
                      <td className="num">{pkr(bar.value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </>
      )}
    </Frame>
  );
}

// Vertical bars for months, with a revenue axis on the left.
function ColumnChart({ bars }: { bars: Bar[] }) {
  const top = niceMax(Math.max(...bars.map((bar) => bar.value)));
  const width = 560;
  const height = 220;
  const left = 44;
  const bottom = 28;
  const plotHeight = height - bottom - 8;
  const slot = (width - left) / bars.length;
  const barWidth = Math.max(4, Math.min(40, slot * 0.7));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((share) => share * top);
  // With many months, label every other one so the labels do not overlap.
  const labelEvery = bars.length > 12 ? Math.ceil(bars.length / 12) : 1;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label={`Revenue by month, ${bars.length} months`}>
      {ticks.map((tick) => {
        const y = 8 + plotHeight - (tick / top) * plotHeight;
        return (
          <g key={tick}>
            <line x1={left} x2={width} y1={y} y2={y} className="grid" />
            <text x={left - 6} y={y + 4} textAnchor="end" className="axis">
              {shortPkr(tick)}
            </text>
          </g>
        );
      })}
      {bars.map((bar, index) => {
        const barHeight = (bar.value / top) * plotHeight;
        const x = left + index * slot + (slot - barWidth) / 2;
        return (
          <g key={bar.label}>
            <rect x={x} y={8 + plotHeight - barHeight} width={barWidth} height={barHeight} rx={3} className="bar">
              <title>{`${bar.label}: ${pkr(bar.value)} (${bar.detail})`}</title>
            </rect>
            {index % labelEvery === 0 && (
              <text x={x + barWidth / 2} y={height - 10} textAnchor="middle" className="axis">
                {bar.label.replace(/ (\d{2})(\d{2})$/, " '$2")}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

// Horizontal bars for products and customers: the name, the bar, then the amount.
function BarList({ bars }: { bars: Bar[] }) {
  const top = Math.max(...bars.map((bar) => bar.value)) || 1;
  return (
    <ol className="bar-list">
      {bars.map((bar) => (
        <li key={bar.label} title={`${bar.label}: ${pkr(bar.value)} (${bar.detail})`}>
          <span className="label">{bar.label}</span>
          <span className="track" aria-hidden="true">
            <span className="fill" style={{ width: `${Math.max(1, (bar.value / top) * 100)}%` }} />
          </span>
          <span className="amount">{pkr(bar.value)}</span>
        </li>
      ))}
    </ol>
  );
}

mount(<SalesChart />);
