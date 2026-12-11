// The widget library: small parts with the same props style (a label for screen readers, the data, a formatter) and
// the same theme (widget.css's variables, which come from the host), so every widget looks alike:
//
//   StatCard     one headline number, with a short hint and a tone (ok, warn, bad, info)
//   StatusBadge  a stock status (ok, low, out) or a purchase order's status, coloured by its meaning
//   PairChart    two bars per day (units sold and units received), in time order
//   BarList      horizontal bars, highest first (the top sellers)
//   DataTable    a table of rows, numeric columns aligned right; a column with a sortValue sorts when its heading
//                is clicked
//   NumbersTable the numbers behind a chart, under "Show the numbers", for screen readers and copying
//
// The reorder form and the purchase-order card call the server themselves, so they stay whole widgets.
//
// Everything is rendered as React text, never as HTML: product and supplier names come from the company's data,
// written by outsiders (SECURITY.md, risk 1; scripts/build-widgets.mjs fails the build on an HTML sink).
import { useState, type ReactNode } from "react";
import { niceMax, shortNumber, sortRows, type Bar, type DayPair, type Tone } from "./format";
import "./components.css";

export function StatCard(props: { label: string; value: string; hint?: string; tone?: Tone }) {
  return (
    <div className={`kpi ${props.tone ?? ""}`} role="group" aria-label={props.label}>
      <span className="kpi-label">{props.label}</span>
      <strong className="kpi-value">{props.value}</strong>
      {props.hint && <span className="kpi-hint">{props.hint}</span>}
    </div>
  );
}

export function StatusBadge(props: { text: string; tone: Tone }) {
  return <span className={`badge ${props.tone}`}>{props.text}</span>;
}

// Two bars per day on one axis: the first series solid, the second lighter beside it. A legend names both.
export function PairChart(props: { label: string; days: DayPair[]; names: [string, string]; format: (value: number) => string }) {
  const top = niceMax(Math.max(0, ...props.days.flatMap((day) => [day.first, day.second])));
  const width = 560;
  const height = 200;
  const left = 40;
  const bottom = 24;
  const plotHeight = height - bottom - 8;
  const slot = (width - left) / Math.max(1, props.days.length);
  const barWidth = Math.max(2, Math.min(16, slot * 0.38));
  const y = (value: number) => 8 + plotHeight - (value / top) * plotHeight;
  // With many days, label only some of them so the labels do not overlap.
  const labelEvery = Math.max(1, Math.ceil(props.days.length / 10));
  return (
    <figure className="pair-chart">
      <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img" aria-label={props.label}>
        {[0, 0.5, 1].map((share) => {
          const tick = share * top;
          return (
            <g key={share}>
              <line x1={left} x2={width} y1={y(tick)} y2={y(tick)} className="grid" />
              <text x={left - 6} y={y(tick) + 4} textAnchor="end" className="axis">
                {shortNumber(tick)}
              </text>
            </g>
          );
        })}
        {props.days.map((day, index) => {
          const x = left + index * slot + slot / 2 - barWidth;
          return (
            <g key={`${day.label}-${index}`}>
              <rect x={x} y={y(day.first)} width={barWidth} height={8 + plotHeight - y(day.first)} rx={2} className="bar">
                <title>{`${day.label}: ${props.names[0]} ${props.format(day.first)}`}</title>
              </rect>
              <rect x={x + barWidth} y={y(day.second)} width={barWidth} height={8 + plotHeight - y(day.second)} rx={2} className="bar second">
                <title>{`${day.label}: ${props.names[1]} ${props.format(day.second)}`}</title>
              </rect>
              {index % labelEvery === 0 && (
                <text x={x + barWidth} y={height - 8} textAnchor="middle" className="axis">
                  {day.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption className="legend">
        <span>
          <i className="swatch" aria-hidden="true" /> {props.names[0]}
        </span>
        <span>
          <i className="swatch second" aria-hidden="true" /> {props.names[1]}
        </span>
      </figcaption>
    </figure>
  );
}

// Horizontal bars: the name, the bar, then the value.
export function BarList(props: { label: string; bars: Bar[]; format: (value: number) => string }) {
  const top = Math.max(0, ...props.bars.map((bar) => bar.value)) || 1;
  return (
    <ol className="bar-list" aria-label={props.label}>
      {props.bars.map((bar) => (
        <li key={bar.label} title={`${bar.label}: ${props.format(bar.value)}${bar.detail ? ` (${bar.detail})` : ""}`}>
          <span className="label">{bar.label}</span>
          <span className="track" aria-hidden="true">
            <span className="fill" style={{ width: `${Math.max(1, (bar.value / top) * 100)}%` }} />
          </span>
          <span className="amount">{props.format(bar.value)}</span>
        </li>
      ))}
    </ol>
  );
}

export interface Column<T> {
  label: string;
  value: (row: T) => ReactNode;
  numeric?: boolean;
  // Set to let the person sort by this column (click its heading). Numbers sort high to low first, text A to Z.
  sortValue?: (row: T) => string | number;
}

export function DataTable<T>(props: {
  label: string;
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  rowClass?: (row: T) => string | undefined;
}) {
  const [sort, setSort] = useState<{ column: string; descending: boolean } | null>(null);
  const sortColumn = sort ? props.columns.find((column) => column.label === sort.column) : undefined;
  const rows = sort && sortColumn?.sortValue ? sortRows(props.rows, sortColumn.sortValue, sort.descending) : props.rows;
  function sortBy(column: Column<T>) {
    setSort((current) =>
      current?.column === column.label ? { column: column.label, descending: !current.descending } : { column: column.label, descending: !!column.numeric },
    );
  }
  return (
    <div className="table-wrap">
      <table className="data-table" aria-label={props.label}>
        <thead>
          <tr>
            {props.columns.map((column) => {
              const active = sort?.column === column.label;
              return (
                <th
                  key={column.label}
                  scope="col"
                  className={column.numeric ? "num" : undefined}
                  aria-sort={active ? (sort!.descending ? "descending" : "ascending") : undefined}
                >
                  {column.sortValue ? (
                    <button type="button" className="sort" onClick={() => sortBy(column)}>
                      {column.label}
                      <span aria-hidden="true">{active ? (sort!.descending ? " ▼" : " ▲") : ""}</span>
                    </button>
                  ) : (
                    column.label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={props.rowKey(row, index)} className={props.rowClass?.(row)}>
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

export function NumbersTable(props: { heading: string; columns: string[]; rows: { label: string; values: string[] }[] }) {
  if (props.rows.length === 0) return null;
  return (
    <details>
      <summary>Show the numbers</summary>
      <DataTable
        label={`${props.heading}: the numbers`}
        rows={props.rows}
        rowKey={(row, index) => `${row.label}-${index}`}
        columns={[
          { label: props.heading, value: (row) => row.label },
          ...props.columns.map((name, index) => ({ label: name, value: (row: { values: string[] }) => row.values[index], numeric: true })),
        ]}
      />
    </details>
  );
}
