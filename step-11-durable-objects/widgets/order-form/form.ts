// The OrderForm's plain logic, kept apart from React so vitest can test it.

// open_order_form's structuredContent (its outputSchema in src/server.ts).
export interface FormOptions {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; category: string; list_price: number }[];
  truncated: boolean;
  today: string;
}

// create_order's structuredContent: the order as saved.
export interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

export interface Line {
  product: string;
  quantity: number;
}

export const MAX_LINES = 20; // create_order's own limit
export const MAX_QUANTITY = 1000;

// The total from today's list prices, as a preview. create_order prices each line
// itself when it saves, and its answer is the figure that counts.
export function estimateTotal(lines: readonly Line[], products: FormOptions["products"]): number {
  const price = new Map(products.map((product) => [product.name, product.list_price]));
  const total = lines.reduce((sum, line) => sum + (price.get(line.product) ?? 0) * line.quantity, 0);
  return Math.round(total * 100) / 100;
}

// What is wrong with the form, in words for the user; empty when it can be placed.
// create_order checks all of this again on the server: this only saves a round trip.
export function problems(customerEmail: string, orderDate: string, today: string, lines: readonly Line[]): string[] {
  const found: string[] = [];
  if (!customerEmail) found.push("Pick a customer.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) found.push("Pick the order's date.");
  else if (orderDate > today) found.push(`The date cannot be after today (${today}).`);
  const chosen = lines.filter((line) => line.product);
  if (chosen.length === 0) found.push("Add at least one product.");
  if (lines.some((line) => !line.product)) found.push("Pick a product on every line, or remove the empty line.");
  const names = chosen.map((line) => line.product);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) found.push(`${repeated} is on two lines. Put it on one line with the total quantity.`);
  if (lines.some((line) => !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY)) {
    found.push(`Each quantity must be a whole number from 1 to ${MAX_QUANTITY}.`);
  }
  return found;
}

// The arguments for create_order: exactly what the model would send. Nothing here
// names a company: the server takes the company from the signed-in token.
export function createOrderArguments(customerEmail: string, orderDate: string, lines: readonly Line[]) {
  return {
    customer_email: customerEmail,
    order_date: orderDate,
    items: lines.map((line) => ({ product: line.product, quantity: line.quantity })),
  };
}
