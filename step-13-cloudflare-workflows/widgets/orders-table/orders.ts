// The OrdersTable's plain logic, kept apart from React so vitest can test it.

// One row of list_orders' structuredContent (its outputSchema in src/server.ts).
export interface Order {
  order_no: number;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
}

export interface OrdersPage {
  orders: Order[];
  nextCursor: string | null;
}

export type SortKey = keyof Order;

// Sorts a copy; text compares by locale, numbers by value. Ties keep their order.
export function sortOrders(orders: readonly Order[], key: SortKey, ascending: boolean): Order[] {
  const direction = ascending ? 1 : -1;
  return [...orders].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    const compared = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return compared * direction;
  });
}

// The filters list_orders accepts. The next page must use the same filters as the
// first, so they are copied from the model's call; anything else is dropped.
const FILTERS = ["from", "to", "customer", "product", "limit"] as const;

export function nextPageArguments(input: Record<string, unknown> | null, cursor: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const name of FILTERS) {
    if (input?.[name] !== undefined && input[name] !== null) args[name] = input[name];
  }
  args.cursor = cursor;
  return args;
}
