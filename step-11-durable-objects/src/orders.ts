import type { Client } from "pg";
import { z } from "zod";
import { QUESTIONS, type Row } from "./sales";

// The production data tools: paging through orders, short summaries, and adding an
// order. Like src/sales.ts, every query is fixed SQL with $-parameters, $1 is always
// the caller's company, and every join matches org_id. They run only inside
// forTenant (src/tenant.ts), so row-level security checks every row as well.

// ---------- list_orders: filters and cursor pagination ----------

// A cursor is where the last page ended: the date and ID of its last order. Pages
// are sorted newest first, by (order_date DESC, order_id DESC). Asking for "orders
// after this one" stays fast and correct even when new orders arrive, unlike
// OFFSET, which skips or repeats rows when the data changes between pages.
//
// A cursor is also bound to the company it was made for (book lesson 18.12): it
// carries a short hash of the company ID, and a cursor made for one company is
// refused for any other. Row-level security would hide the other company's rows
// anyway; the binding means a page handle never crosses companies at all. The hash,
// not the ID itself, so the model never handles a company ID.
const Cursor = z.object({
  d: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  i: z.number().int().positive(),
  c: z.string().regex(/^[0-9a-f]{16}$/),
});
type Cursor = z.infer<typeof Cursor>;
type Position = Omit<Cursor, "c">;

async function companyTag(orgId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`list_orders cursor:${orgId}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Opaque to the model: it passes the string back unchanged.
export async function encodeCursor(orgId: string, position: Position): Promise<string> {
  const cursor: Cursor = { ...position, c: await companyTag(orgId) };
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Anything that is not a cursor this server made for this company becomes null,
// never an exception.
export async function decodeCursor(orgId: string, text: string): Promise<Position | null> {
  let parsed: ReturnType<typeof Cursor.safeParse>;
  try {
    parsed = Cursor.safeParse(JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/"))));
  } catch {
    return null;
  }
  if (!parsed.success || parsed.data.c !== (await companyTag(orgId))) return null;
  return { d: parsed.data.d, i: parsed.data.i };
}

export const LIST_ORDERS_SQL = `
  SELECT o.order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         cu.name AS customer, cu.city,
         count(*)::int AS lines, round(sum(i.quantity * i.unit_price), 2)::float8 AS total
  FROM public.orders o
  JOIN public.customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE '%' || $4 || '%')
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1 FROM public.order_items fi
          JOIN public.products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
          WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE '%' || $5 || '%'))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_no, o.order_date, cu.name, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

export interface OrderFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
}

// A % or _ typed by the user is a plain character in the filter, not a wildcard.
function likeText(text: string | undefined): string | null {
  return text ? text.replace(/[\\%_]/g, (c) => `\\${c}`) : null;
}

export async function listOrders(db: Client, orgId: string, filters: OrderFilters, after: Position | null, limit: number) {
  // One row more than asked: if it comes back, there is another page.
  const { rows } = await db.query<Row & { order_id: number; order_date: string }>(LIST_ORDERS_SQL, [
    orgId,
    filters.from ?? null,
    filters.to ?? null,
    likeText(filters.customer),
    likeText(filters.product),
    after?.d ?? null,
    after?.i ?? null,
    limit + 1,
  ]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? await encodeCursor(orgId, { d: last.order_date, i: last.order_id }) : null;
  // order_id is the database's internal number; people use order_no.
  const orders = page.map(({ order_id: _id, ...order }) => order);
  return { orders, nextCursor };
}

// ---------- get_sales_summary: totals that fit in a model's context ----------

export const SUMMARY_GROUPS = {
  month: { question: "monthly_revenue", title: "Revenue and orders by month" },
  product: { question: "top_products", title: "Revenue and units by product" },
  customer: { question: "best_customers", title: "Revenue and orders by customer" },
} as const;
export type SummaryGroup = keyof typeof SUMMARY_GROUPS;
export const SUMMARY_GROUP_NAMES = Object.keys(SUMMARY_GROUPS) as [SummaryGroup, ...SummaryGroup[]];

// The same reviewed SQL as answer_business_question, plus one grand total.
export const SUMMARY_TOTAL_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
  FROM public.orders o
  JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)`;

export async function salesSummary(db: Client, orgId: string, group: SummaryGroup, from: string | undefined, to: string | undefined, limit: number) {
  const { question } = SUMMARY_GROUPS[group];
  const spec = QUESTIONS[question];
  const params: unknown[] = [orgId, from ?? null, to ?? null];
  if (spec.usesLimit) params.push(limit);
  const groups = (await db.query<Row>(spec.sql, params)).rows;
  const total = (await db.query<{ orders: number; revenue: number }>(SUMMARY_TOTAL_SQL, [orgId, from ?? null, to ?? null])).rows[0] ?? {
    orders: 0,
    revenue: 0,
  };
  return { groups, total };
}

// ---------- create_order: validated, in one transaction ----------

export const FIND_CUSTOMER_SQL = `
  SELECT customer_id, name, city FROM public.customers WHERE org_id = $1 AND lower(email) = lower($2)`;
export const FIND_PRODUCTS_SQL = `
  SELECT product_id, name, list_price::float8 AS list_price FROM public.products
  WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;
// Order numbers are per company (SO-1000, SO-1001...). A transaction-level advisory
// lock on the company makes two simultaneous calls take turns, so they can never
// pick the same number. It is released at COMMIT or ROLLBACK, which suits Hyperdrive.
export const LOCK_ORDER_NUMBERS_SQL = "SELECT pg_advisory_xact_lock(hashtext('order_no:' || $1))";
export const NEXT_ORDER_NO_SQL = `
  SELECT 'SO-' || (coalesce(max(substring(order_no FROM '^SO-(\\d+)$')::int), 999) + 1) AS order_no
  FROM public.orders WHERE org_id = $1`;
export const INSERT_ORDER_SQL = `
  INSERT INTO public.orders (org_id, order_no, order_date, customer_id)
  VALUES ($1, $2, $3::date, $4) RETURNING order_id`;
// unit_price is the product's list price NOW, copied on purpose (step 05's design):
// later price changes must not rewrite this order.
export const INSERT_ITEM_SQL = `
  INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, $4, p.list_price
  FROM public.products p WHERE p.org_id = $1 AND p.product_id = $3`;

export interface NewOrder {
  customerEmail: string;
  orderDate: string;
  items: { product: string; quantity: number }[];
}

// A problem the model can fix by changing its input (not a database failure).
export class OrderInputError extends Error {}

export async function createOrder(db: Client, orgId: string, input: NewOrder) {
  const customer = (await db.query<{ customer_id: number; name: string; city: string }>(FIND_CUSTOMER_SQL, [orgId, input.customerEmail]))
    .rows[0];
  // The same words whether the customer does not exist or belongs to another company,
  // so the answer never reveals another company's data (book lesson 19.10).
  if (!customer) throw new OrderInputError(`No customer with the email ${input.customerEmail} was found in your company.`);

  const wanted = input.items.map((item) => item.product.toLowerCase());
  const found = (await db.query<{ product_id: number; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [orgId, wanted])).rows;
  const byName = new Map(found.map((product) => [product.name.toLowerCase(), product]));
  const missing = input.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => item.product);
  if (missing.length > 0) throw new OrderInputError(`No product named ${missing.join(", ")} was found in your company.`);

  await db.query(LOCK_ORDER_NUMBERS_SQL, [orgId]);
  const orderNo = (await db.query<{ order_no: string }>(NEXT_ORDER_NO_SQL, [orgId])).rows[0]!.order_no;
  const orderId = (await db.query<{ order_id: number }>(INSERT_ORDER_SQL, [orgId, orderNo, input.orderDate, customer.customer_id])).rows[0]!
    .order_id;

  const lines = [];
  for (const item of input.items) {
    const product = byName.get(item.product.toLowerCase())!;
    await db.query(INSERT_ITEM_SQL, [orgId, orderId, product.product_id, item.quantity]);
    lines.push({
      product: product.name,
      quantity: item.quantity,
      unit_price: product.list_price,
      line_total: Math.round(item.quantity * product.list_price * 100) / 100,
    });
  }
  const total = Math.round(lines.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100;
  return { order_no: orderNo, order_date: input.orderDate, customer: customer.name, city: customer.city, lines, total };
}

// ---------- open_order_form: the choices for the order form (step 09) ----------

// The OrderForm widget's pickers: the company's customers and products. The form
// sends create_order the customer's email and the product's exact name, the same
// arguments a model would, so create_order checks them all again before saving.
// At most FORM_LIMIT of each, so the tool result stays small enough for a chat.
export const FORM_LIMIT = 200;
export const FORM_CUSTOMERS_SQL = `
  SELECT name, email, city FROM public.customers
  WHERE org_id = $1 ORDER BY name, email LIMIT $2`;
export const FORM_PRODUCTS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price
  FROM public.products p
  JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 ORDER BY p.name LIMIT $2`;

export async function orderFormOptions(db: Client, orgId: string) {
  // One more than the limit tells us whether a list was cut short.
  const customers = (await db.query<{ name: string; email: string; city: string }>(FORM_CUSTOMERS_SQL, [orgId, FORM_LIMIT + 1])).rows;
  const products = (await db.query<{ name: string; category: string; list_price: number }>(FORM_PRODUCTS_SQL, [orgId, FORM_LIMIT + 1]))
    .rows;
  return {
    customers: customers.slice(0, FORM_LIMIT),
    products: products.slice(0, FORM_LIMIT),
    truncated: customers.length > FORM_LIMIT || products.length > FORM_LIMIT,
  };
}
