// OrdersTable widget, linked to the list_orders tool (src/server.ts).
//
// The first page arrives as the tool result the model asked for. "Load more" asks
// the server for the next page itself, through app.callServerTool: the host sends
// that call to /mcp with the same signed-in token, so the company still comes from
// the token and the widget can never pick another one.
import { useEffect, useMemo, useState } from "react";
import { Frame, mount, pkr, textOf, useWidget, type ToolResult } from "../shared/widget";
import { nextPageArguments, sortOrders, type Order, type OrdersPage, type SortKey } from "./orders";
import "./orders-table.css";

const COLUMNS: { key: SortKey; label: string; numeric?: boolean }[] = [
  { key: "order_no", label: "Order", numeric: true },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "city", label: "City" },
  { key: "lines", label: "Lines", numeric: true },
  { key: "total", label: "Total", numeric: true },
];

function OrdersTable() {
  const state = useWidget<OrdersPage>("OrdersTable");
  const [orders, setOrders] = useState<Order[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new tool result (the model called list_orders again) starts the table afresh.
  useEffect(() => {
    if (!state.data) return;
    setOrders(state.data.orders);
    setCursor(state.data.nextCursor);
    setLoadError(null);
  }, [state.data]);

  const shown = useMemo(() => (sort ? sortOrders(orders, sort.key, sort.ascending) : orders), [orders, sort]);

  async function loadMore() {
    if (!state.app || !cursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      const result = (await state.app.callServerTool({
        name: "list_orders",
        arguments: nextPageArguments(state.input, cursor),
      })) as ToolResult;
      const page = result.structuredContent as OrdersPage | undefined;
      if (result.isError || !page) {
        setLoadError(textOf(result) || "Could not load more orders.");
        return;
      }
      setOrders((current) => [...current, ...page.orders]);
      setCursor(page.nextCursor);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }

  function sortBy(key: SortKey) {
    setSort((current) => ({ key, ascending: current?.key === key ? !current.ascending : true }));
  }

  return (
    <Frame title="Orders" state={state}>
      {orders.length === 0 ? (
        <p className="note">No orders match.</p>
      ) : (
        <>
          <div className="table-wrap">
            <table>
              <caption className="note">
                {orders.length} order{orders.length === 1 ? "" : "s"} shown{cursor ? ", more available" : ""}. Totals in PKR.
              </caption>
              <thead>
                <tr>
                  {COLUMNS.map((column) => {
                    const active = sort?.key === column.key;
                    return (
                      <th
                        key={column.key}
                        scope="col"
                        className={column.numeric ? "num" : undefined}
                        aria-sort={active ? (sort!.ascending ? "ascending" : "descending") : "none"}
                      >
                        <button type="button" className="sort" onClick={() => sortBy(column.key)}>
                          {column.label}
                          <span aria-hidden="true">{active ? (sort!.ascending ? " ▲" : " ▼") : ""}</span>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {shown.map((order) => (
                  <tr key={order.order_no}>
                    <td className="num">{order.order_no}</td>
                    <td>{order.order_date}</td>
                    <td>{order.customer}</td>
                    <td>{order.city}</td>
                    <td className="num">{order.lines}</td>
                    <td className="num">{pkr(order.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {loadError && (
            <p className="note error" role="alert">
              {loadError}
            </p>
          )}
          {cursor && (
            <button type="button" onClick={loadMore} disabled={loading || !state.app}>
              {loading ? "Loading…" : "Load more"}
            </button>
          )}
        </>
      )}
    </Frame>
  );
}

mount(<OrdersTable />);
