// Step 19: the widget library. Small parts with the same props style (a label for screen readers, the data, the
// currency) and the same theme (widget.css's variables, which come from the host), so every widget looks alike and
// the dashboard can be put together from them:
//
//   KpiCard      one headline number with its change against the period before
//   ColumnChart  vertical bars in time order (months), with optional estimate bars after them
//   BarList      horizontal bars, highest first (products, customers, cities)
//   DataTable    a plain table of rows, with numeric columns aligned right
//   NumbersTable the numbers behind a chart, under "Show the numbers", for screen readers and copying
//
// The order form (widgets/order-form) and the report task (widgets/report-task) are the library's form and report:
// they call the server themselves, so they stay whole widgets.
//
// Everything is rendered as React text, never as HTML: names come from the company's data, written by outsiders
// (SECURITY.md, risk 1; scripts/build-widgets.mjs fails the build on an HTML sink).
import type { ReactNode } from "react";
import { changeOf, niceMax, shortPkr, type Bar } from "./chart";
import { money } from "./widget";
import "./components.css";

export function KpiCard(props: { label: string; value: string; now: number; before: number; beforeLabel: string }) {
  const change = changeOf(props.now, props.before);
  return (
    <div className="kpi" role="group" aria-label={props.label}>
      <span className="kpi-label">{props.label}</span>
      <strong className="kpi-value">{props.value}</strong>
      <span className={`kpi-change ${change.direction}`} title={`Against ${props.beforeLabel}`}>
        {change.direction === "up" ? "▲ " : change.direction === "down" ? "▼ " : ""}
        {change.text}
      </span>
    </div>
  );
}

// Vertical bars for months, with an amount axis on the left. Estimate bars (a forecast) follow the real ones,
// drawn hollow and dashed, so nobody mistakes them for sales.
export function ColumnChart(props: { label: string; bars: Bar[]; estimates?: Bar[]; currency?: string }) {
  const all = [...props.bars, ...(props.estimates ?? [])];
  const top = niceMax(Math.max(0, ...all.map((bar) => bar.value)));
  const width = 560;
  const height = 220;
  const left = 44;
  const bottom = 28;
  const plotHeight = height - bottom - 8;
  const slot = (width - left) / Math.max(1, all.length);
  const barWidth = Math.max(4, Math.min(40, slot * 0.7));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((share) => share * top);
  // With many months, label every other one so the labels do not overlap.
  const labelEvery = all.length > 12 ? Math.ceil(all.length / 12) : 1;
  const estimateFrom = props.bars.length;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label={props.label}>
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
      {all.map((bar, index) => {
        const barHeight = (bar.value / top) * plotHeight;
        const x = left + index * slot + (slot - barWidth) / 2;
        const estimate = index >= estimateFrom;
        return (
          <g key={`${bar.label}-${index}`}>
            <rect x={x} y={8 + plotHeight - barHeight} width={barWidth} height={barHeight} rx={3} className={estimate ? "bar estimate" : "bar"}>
              <title>{`${bar.label}${estimate ? " (estimate)" : ""}: ${money(bar.value, props.currency)} (${bar.detail})`}</title>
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

// Horizontal bars: the name, the bar, then the amount.
export function BarList(props: { label: string; bars: Bar[]; currency?: string }) {
  const top = Math.max(0, ...props.bars.map((bar) => bar.value)) || 1;
  return (
    <ol className="bar-list" aria-label={props.label}>
      {props.bars.map((bar) => (
        <li key={bar.label} title={`${bar.label}: ${money(bar.value, props.currency)} (${bar.detail})`}>
          <span className="label">{bar.label}</span>
          <span className="track" aria-hidden="true">
            <span className="fill" style={{ width: `${Math.max(1, (bar.value / top) * 100)}%` }} />
          </span>
          <span className="amount">{money(bar.value, props.currency)}</span>
        </li>
      ))}
    </ol>
  );
}

export interface Column<T> {
  label: string;
  value: (row: T) => ReactNode;
  numeric?: boolean;
}

export function DataTable<T>(props: { label: string; columns: Column<T>[]; rows: T[]; rowKey: (row: T, index: number) => string }) {
  return (
    <div className="table-wrap">
      <table className="data-table" aria-label={props.label}>
        <thead>
          <tr>
            {props.columns.map((column) => (
              <th key={column.label} scope="col" className={column.numeric ? "num" : undefined}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((row, index) => (
            <tr key={props.rowKey(row, index)}>
              {props.columns.map((column) => (
                <td key={column.label} className={column.numeric ? "num" : undefined}>
                  {column.value(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function NumbersTable(props: { heading: string; bars: Bar[]; estimates?: Bar[]; currency?: string }) {
  const rows = [...props.bars.map((bar) => ({ ...bar, estimate: false })), ...(props.estimates ?? []).map((bar) => ({ ...bar, estimate: true }))];
  if (rows.length === 0) return null;
  return (
    <details>
      <summary>Show the numbers</summary>
      <DataTable
        label={`${props.heading}: the numbers`}
        rows={rows}
        rowKey={(row, index) => `${row.label}-${index}`}
        columns={[
          { label: props.heading, value: (row) => (row.estimate ? `${row.label} (estimate)` : row.label) },
          { label: "Details", value: (row) => row.detail },
          { label: "Amount", value: (row) => money(row.value, props.currency), numeric: true },
        ]}
      />
    </details>
  );
}
