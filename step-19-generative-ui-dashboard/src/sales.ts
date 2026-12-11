import type { Client } from "pg";
import { quoted } from "./untrusted";

// Step 16: a value from the flat sheet or the tables (a customer, a city list, a product, a category), written by
// people outside the chat, quoted as data before it goes into a sentence (src/untrusted.ts).
const q = (value: Row[string] | undefined) => quoted(String(value ?? ""));

// Every query the sales tools can run. The model never writes SQL: it picks a
// question by name, and the values it may vary (dates, how many rows) travel as
// $-parameters, never pasted into the SQL text.
//
// $1 is ALWAYS the caller's company (org_id from the verified token), and every join
// matches org_id too, the same way the foreign keys do. Dates come back as
// YYYY-MM-DD text and money as numbers, so the model reads them as written.

export type Row = Record<string, string | number | boolean | null>;

// Shared WHERE clause: this company, optionally between two dates (inclusive).
const IN_PERIOD = `o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)`;

// Joins that keep both sides in the same company.
const ITEMS = "JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id";
const PRODUCTS = "JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id";
const CATEGORIES = "JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id";
const CUSTOMERS = "JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id";
const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";

interface Question {
  title: string;
  usesLimit: boolean; // true: $4 is the number of rows to return
  sql: string;
}

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue and number of orders per month",
    usesLimit: false,
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM public.orders o ${ITEMS}
          WHERE ${IN_PERIOD}
          GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Products that brought in the most revenue",
    usesLimit: true,
    sql: `SELECT p.name AS product, c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM public.orders o ${ITEMS} ${PRODUCTS} ${CATEGORIES}
          WHERE ${IN_PERIOD}
          GROUP BY p.product_id, p.name, c.name ORDER BY revenue DESC, product LIMIT $4`,
  },
  best_customers: {
    title: "Customers who bought the most",
    usesLimit: true,
    sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM public.orders o ${ITEMS} ${CUSTOMERS}
          WHERE ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue and units per product category",
    usesLimit: false,
    sql: `SELECT c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM public.orders o ${ITEMS} ${PRODUCTS} ${CATEGORIES}
          WHERE ${IN_PERIOD}
          GROUP BY c.category_id, c.name ORDER BY revenue DESC, category`,
  },
  revenue_by_city: {
    title: "Revenue per customer city (the customer's current city)",
    usesLimit: false,
    sql: `SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
                 count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM public.orders o ${ITEMS} ${CUSTOMERS}
          WHERE ${IN_PERIOD}
          GROUP BY cu.city ORDER BY revenue DESC, city`,
  },
  average_order_value: {
    title: "Number of orders, total revenue, average and largest order",
    usesLimit: false,
    sql: `SELECT count(*)::int AS orders, coalesce(round(sum(total), 2), 0)::float8 AS revenue,
                 coalesce(round(avg(total), 2), 0)::float8 AS average_order_value,
                 coalesce(round(max(total), 2), 0)::float8 AS largest_order
          FROM (SELECT sum(i.quantity * i.unit_price) AS total
                FROM public.orders o ${ITEMS}
                WHERE ${IN_PERIOD}
                GROUP BY o.order_id) AS per_order`,
  },
  repeat_customers: {
    title: "Customers with two or more orders",
    usesLimit: true,
    sql: `SELECT cu.name AS customer, count(*)::int AS orders,
                 to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
                 to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
          FROM public.orders o ${CUSTOMERS}
          WHERE ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name HAVING count(*) >= 2
          ORDER BY orders DESC, customer LIMIT $4`,
  },
  products_not_sold: {
    title: "Products in the catalog with no sales in the period",
    usesLimit: false,
    sql: `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
          FROM public.products p
          JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
          WHERE p.org_id = $1
            AND NOT EXISTS (
              SELECT 1 FROM public.order_items i
              JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
              WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_PERIOD})
          ORDER BY product`,
  },
  sale_prices_by_product: {
    title: "Each product's catalog price and the prices it actually sold at",
    usesLimit: false,
    sql: `SELECT p.name AS product, p.list_price::float8 AS list_price,
                 min(i.unit_price)::float8 AS lowest_sale_price, max(i.unit_price)::float8 AS highest_sale_price,
                 count(DISTINCT i.unit_price)::int AS different_prices
          FROM public.orders o ${ITEMS} ${PRODUCTS}
          WHERE ${IN_PERIOD}
          GROUP BY p.product_id, p.name, p.list_price ORDER BY different_prices DESC, product`,
  },
  customers_by_last_order: {
    title: "Customers by their last order, longest-quiet first",
    usesLimit: true,
    sql: `SELECT cu.name AS customer, cu.city, to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
                 (current_date - max(o.order_date))::int AS days_since_last_order
          FROM public.orders o ${CUSTOMERS}
          WHERE ${IN_PERIOD}
          GROUP BY cu.customer_id, cu.name, cu.city ORDER BY max(o.order_date), customer LIMIT $4`,
  },
} as const satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export async function answerQuestion(
  db: Client,
  orgId: string,
  name: QuestionName,
  options: { from?: string; to?: string; limit: number },
): Promise<Row[]> {
  const question: Question = QUESTIONS[name];
  const params: unknown[] = [orgId, options.from ?? null, options.to ?? null];
  if (question.usesLimit) params.push(options.limit);
  return (await db.query<Row>(question.sql, params)).rows;
}

// ---------- describe_schema ----------

// What each table is for, in words; the columns and keys are read from Postgres itself.
export const TABLE_PURPOSES = {
  categories: "Product groups, such as Spices. Each name is stored once per company.",
  customers: "The companies that buy from us: name, email and current city, each stored once.",
  products: "The catalog: each product's name, category and today's list price.",
  orders: "One row per order: its number, date and the customer who placed it.",
  order_items:
    "One row per product in an order: quantity and the unit price at the time of sale (kept on purpose, so old orders keep their real price).",
} as const;
const TABLES = Object.keys(TABLE_PURPOSES);

const CONSTRAINT_KINDS: Record<string, string> = { p: "primary key", f: "foreign key", u: "unique", c: "check" };

export async function describeSchema(db: Client, orgId: string) {
  // pg_catalog is readable by every role, unlike information_schema's key views.
  const columns = await db.query<{ table: string; column: string; type: string; not_null: boolean }>(
    `SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
    [TABLES],
  );
  const constraints = await db.query<{ table: string; kind: string; definition: string }>(
    `SELECT c.relname AS table, con.contype::text AS kind, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1) AND con.contype IN ('p', 'f', 'u', 'c')
     ORDER BY c.relname, con.contype, con.conname`,
    [TABLES],
  );
  const counts = await db.query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM public.categories  WHERE org_id = $1)::int AS categories,
            (SELECT count(*) FROM public.customers   WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM public.products    WHERE org_id = $1)::int AS products,
            (SELECT count(*) FROM public.orders      WHERE org_id = $1)::int AS orders,
            (SELECT count(*) FROM public.order_items WHERE org_id = $1)::int AS order_items`,
    [orgId],
  );

  return TABLES.map((table) => ({
    table,
    purpose: TABLE_PURPOSES[table as keyof typeof TABLE_PURPOSES],
    rowsForYourCompany: counts.rows[0]?.[table] ?? 0,
    columns: columns.rows
      .filter((row) => row.table === table)
      .map((row) => ({ name: row.column, type: row.type, required: row.not_null })),
    keys: constraints.rows
      .filter((row) => row.table === table)
      .map((row) => ({ kind: CONSTRAINT_KINDS[row.kind] ?? row.kind, definition: row.definition })),
  }));
}

// ---------- compare_designs ----------

interface Comparison {
  title: string;
  flatSql: string; // against staging.flat_sales, the sheet as it arrived
  normalizedSql: string; // against the 3NF tables
  differences: (flat: Row[], normalized: Row[]) => string[];
}

const num = (value: Row[string] | undefined) => Number(value ?? 0);

export const COMPARISONS = {
  customer_cities: {
    title: "Which city is each customer in?",
    flatSql: `SELECT customer_name AS customer, count(DISTINCT customer_city)::int AS cities,
                     string_agg(DISTINCT customer_city, ', ') AS city_values, count(*)::int AS rows
              FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer_name`,
    normalizedSql: `SELECT name AS customer, city FROM public.customers WHERE org_id = $1 ORDER BY name`,
    differences: (flat, normalized) =>
      flat
        .filter((row) => num(row.cities) > 1)
        .map((row) => {
          const now = normalized.find((other) => other.customer === row.customer)?.city;
          return (
            `Update anomaly: ${q(row.customer)} has ${row.cities} cities in the flat sheet (${q(row.city_values)}), because the ` +
            `city is typed again on each of its ${row.rows} rows and only some were changed. The customers table stores ` +
            `it once: ${now === undefined ? "unknown" : q(now)}.`
          );
        }),
  },
  product_categories: {
    title: "Which category is each product in?",
    flatSql: `SELECT product_name AS product, count(DISTINCT category)::int AS categories,
                     string_agg(DISTINCT category, ', ') AS category_values, count(*)::int AS rows
              FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_name ORDER BY product_name`,
    normalizedSql: `SELECT p.name AS product, c.name AS category
                    FROM public.products p
                    JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
                    WHERE p.org_id = $1 ORDER BY p.name`,
    differences: (flat) => [
      ...flat
        .filter((row) => num(row.categories) > 1 && !String(row.product).includes(";"))
        .map((row) => `Update anomaly: ${q(row.product)} has ${row.categories} categories in the flat sheet (${q(row.category_values)}). In 3NF it points to one row of categories.`),
      ...flat
        .filter((row) => String(row.product).includes(";"))
        .map((row) => `Breaks 1NF: one cell holds several products (${q(row.product)}). The normalized tables have one order_items row per product.`),
    ],
  },
  revenue_by_category: {
    title: "Revenue per category",
    flatSql: `SELECT category, count(*)::int AS rows,
                     coalesce(round(sum(CASE WHEN quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$'
                                        THEN quantity::int * unit_price::numeric END), 2), 0)::float8 AS revenue,
                     (count(*) FILTER (WHERE quantity !~ '^[0-9]+$'))::int AS unreadable_rows
              FROM staging.flat_sales WHERE org_id = $1 GROUP BY category ORDER BY category`,
    normalizedSql: `SELECT c.name AS category, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
                    FROM public.order_items i
                    JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
                    JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
                    WHERE i.org_id = $1 GROUP BY c.name ORDER BY c.name`,
    differences: (flat, normalized) => {
      const known = new Set(normalized.map((row) => row.category));
      const flatTotal = flat.reduce((sum, row) => sum + num(row.revenue), 0);
      const realTotal = normalized.reduce((sum, row) => sum + num(row.revenue), 0);
      const unreadable = flat.reduce((sum, row) => sum + num(row.unreadable_rows), 0);
      return [
        ...flat
          .filter((row) => !known.has(row.category) && !String(row.category).includes(";"))
          .map((row) => `${q(row.category)} is a category only in the flat sheet (${row.rows} rows): a typo the categories table cannot have.`),
        ...(unreadable > 0
          ? [`${unreadable} flat rows hold lists like "6; 9" in quantity, so their revenue cannot be added up (breaks 1NF).`]
          : []),
        `Total revenue: ${flatTotal.toFixed(2)} from the flat sheet against ${realTotal.toFixed(2)} from the normalized tables (${(realTotal - flatTotal).toFixed(2)} missing from the sheet's total).`,
      ];
    },
  },
  sales_lines: {
    title: "How many sales lines and orders are there?",
    flatSql: `SELECT count(*)::int AS rows, count(DISTINCT order_no)::int AS orders,
                     (count(*) FILTER (WHERE product_name LIKE '%;%'))::int AS rows_with_several_products
              FROM staging.flat_sales WHERE org_id = $1`,
    normalizedSql: `SELECT count(*)::int AS order_items, count(DISTINCT order_id)::int AS orders
                    FROM public.order_items WHERE org_id = $1`,
    differences: (flat, normalized) => {
      const sheet = flat[0] ?? {};
      const lines = normalized[0] ?? {};
      return [
        `The flat sheet has ${sheet.rows} rows but there are ${lines.order_items} sales lines: ${sheet.rows_with_several_products} rows squeeze several products into one row, so counting rows does not count sales.`,
      ];
    },
  },
} as const satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export async function compareDesigns(db: Client, orgId: string, name: ComparisonName) {
  const comparison: Comparison = COMPARISONS[name];
  const flat = (await db.query<Row>(comparison.flatSql, [orgId])).rows;
  const normalized = (await db.query<Row>(comparison.normalizedSql, [orgId])).rows;
  return { title: comparison.title, flat, normalized, differences: comparison.differences(flat, normalized) };
}
