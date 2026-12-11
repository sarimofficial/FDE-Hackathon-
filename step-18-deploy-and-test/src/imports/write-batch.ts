// Writes ONE queue message (up to 50 CSV rows) to Neon in a fixed number of statements, inside the
// transaction that the consumer already opened with forTenant (src/imports/consumer.ts).
//
// Why not call createOrder once per row (what create_order does)? A row costs about nine round trips
// that way, so a 50-row message is about 450 queries: slow, hard on Neon, and a lot of CPU for a
// Worker. Here the whole message takes about ten statements, however many rows it has:
//   1. the customers and the products the rows name, one query each (every one filtered by org_id,
//      and row-level security still applies, so another company's customer is simply "not found");
//   2. the company's order-number lock and the next number, then ONE insert for all the orders,
//      ONE for their lines (each priced at the product's list price now, as create_order does), and
//      ONE for the rows' records in import_rows;
//   3. one insert for the rows that failed, each with its reason.
// Order numbers come from the same lock and the same query as create_order, so an import and a
// person placing an order at the same moment take turns and never pick the same number.
//
// Everything here is one transaction: a message is recorded completely or not at all, so a retry
// starts clean. A row whose values are wrong never reaches the database (checkRow caught it); a row
// that names a customer or product the company does not have is recorded as failed. Nothing the
// database could refuse for one row is left over (quantity, date and text are checked first), so an
// unexpected database error is not the row's fault: it aborts the message, which is retried.
import type { Client } from "pg";
import { LOCK_ORDER_NUMBERS_SQL, NEXT_ORDER_NO_SQL } from "../orders";
import { INSERT_FAILED_ROWS_SQL, RECORDED_ROWS_SQL } from "./imports";
import type { ImportMessage } from "./message";
import { quoted } from "../untrusted";

// Every fixed query filters by org_id itself (the query check in test/data-matrix.test.ts runs the
// two lookups for another company's names, with and without the policies).
export const FIND_CUSTOMERS_SQL = `
  SELECT customer_id, lower(email) AS email FROM public.customers
  WHERE org_id = $1 AND lower(email) = ANY ($2::text[])`;
export const FIND_PRODUCTS_SQL = `
  SELECT product_id, lower(name) AS name FROM public.products
  WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;
export const INSERT_ORDERS_SQL = `
  INSERT INTO public.orders (org_id, order_no, order_date, customer_id)
  SELECT $1, t.order_no, t.order_date, t.customer_id
  FROM unnest($2::text[], $3::date[], $4::int[]) AS t(order_no, order_date, customer_id)
  RETURNING order_id, order_no`;
// unit_price is the product's list price NOW, copied on purpose (step 05's design).
export const INSERT_ITEMS_SQL = `
  INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, t.order_id, t.product_id, t.quantity, p.list_price
  FROM unnest($2::int[], $3::int[], $4::int[]) AS t(order_id, product_id, quantity)
  JOIN public.products p ON p.org_id = $1 AND p.product_id = t.product_id`;
export const INSERT_CREATED_ROWS_SQL = `
  INSERT INTO public.import_rows (org_id, import_id, row_no, outcome, order_no)
  SELECT $1, $2, t.row_no, 'created', t.order_no FROM unnest($3::int[], $4::text[]) AS t(row_no, order_no)`;

export type CheckedRow = { row_no: number; customerEmail: string; product: string; quantity: number; orderDate: string };
export type RowFailure = { row_no: number; code: string; reason: string };

export interface Written {
  created: number;
  failed: number;
  alreadyRecorded: number;
}

// rows: the message's rows that passed checkRow, and rejected: the ones that did not (with their reasons).
export async function writeBatch(
  pg: Client,
  orgId: string,
  importId: string,
  message: ImportMessage,
  checked: CheckedRow[],
  rejected: RowFailure[],
): Promise<Written> {
  const failures = [...rejected];
  const orders: { row_no: number; customer_id: number; product_id: number; quantity: number; orderDate: string }[] = [];

  if (checked.length > 0) {
    const emails = [...new Set(checked.map((row) => row.customerEmail.toLowerCase()))];
    const names = [...new Set(checked.map((row) => row.product.toLowerCase()))];
    const customers = new Map(
      (await pg.query<{ customer_id: number; email: string }>(FIND_CUSTOMERS_SQL, [orgId, emails])).rows.map((r) => [r.email, r.customer_id]),
    );
    const products = new Map(
      (await pg.query<{ product_id: number; name: string }>(FIND_PRODUCTS_SQL, [orgId, names])).rows.map((r) => [r.name, r.product_id]),
    );
    for (const row of checked) {
      const customerId = customers.get(row.customerEmail.toLowerCase());
      const productId = products.get(row.product.toLowerCase());
      // The same words whether the customer or product does not exist or belongs to another company,
      // so a row never reveals another company's data (book lesson 19.10).
      if (customerId === undefined) {
        failures.push({ row_no: row.row_no, code: "unknown_customer", reason: `No customer with the email ${quoted(row.customerEmail)} was found in your company.` });
      } else if (productId === undefined) {
        failures.push({ row_no: row.row_no, code: "unknown_product", reason: `No product named ${quoted(row.product)} was found in your company.` });
      } else {
        orders.push({ row_no: row.row_no, customer_id: customerId, product_id: productId, quantity: row.quantity, orderDate: row.orderDate });
      }
    }
  }

  if (orders.length > 0) {
    // The company's order-number lock (released at COMMIT), then the next free number, as create_order does.
    await pg.query(LOCK_ORDER_NUMBERS_SQL, [orgId]);
    const first = Number((await pg.query<{ order_no: string }>(NEXT_ORDER_NO_SQL, [orgId])).rows[0]!.order_no.slice("SO-".length));
    const numbers = orders.map((_, index) => `SO-${first + index}`);
    const inserted = await pg.query<{ order_id: number; order_no: string }>(INSERT_ORDERS_SQL, [
      orgId,
      numbers,
      orders.map((order) => order.orderDate),
      orders.map((order) => order.customer_id),
    ]);
    const idByNumber = new Map(inserted.rows.map((row) => [row.order_no, row.order_id]));
    await pg.query(INSERT_ITEMS_SQL, [orgId, numbers.map((number) => idByNumber.get(number)), orders.map((order) => order.product_id), orders.map((order) => order.quantity)]);
    await pg.query(INSERT_CREATED_ROWS_SQL, [orgId, importId, orders.map((order) => order.row_no), numbers]);
  }

  if (failures.length > 0) {
    await pg.query(INSERT_FAILED_ROWS_SQL, [
      orgId,
      importId,
      failures.map((failure) => failure.row_no),
      failures.map((failure) => failure.code),
      failures.map((failure) => failure.reason),
    ]);
  }
  return { created: orders.length, failed: failures.length, alreadyRecorded: message.rows.length - orders.length - failures.length };
}

// The rows of a message that an earlier delivery has not recorded yet (so a repeat skips the rest).
export async function unrecordedRows(pg: Client, orgId: string, importId: string, message: ImportMessage): Promise<ImportMessage["rows"]> {
  const recorded = new Set(
    (await pg.query<{ row_no: number }>(RECORDED_ROWS_SQL, [orgId, importId, message.rows.map((row) => row.row_no)])).rows.map((row) => row.row_no),
  );
  return message.rows.filter((row) => !recorded.has(row.row_no));
}
