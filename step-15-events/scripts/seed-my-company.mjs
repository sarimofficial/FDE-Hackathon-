// Copies the demo company's sample sales into one real company, so a signed-in
// user of that company sees data.
//
//   npm run db:seed -- --org <organizationId>
//
// The organization ID is the company's ID in Better Auth (the D1 "organization"
// table); it is the org_id claim in that user's access token.
//
// Everything is copied in ONE transaction: all of it lands or none does. New rows
// get new IDs, so references are matched by natural keys (category and product
// names, customer emails, order numbers). A company that already has sales is left
// alone, so running it twice changes nothing.
import pg from "pg";

const DEMO = "demo";
const index = process.argv.indexOf("--org");
const org = index > -1 ? process.argv[index + 1] : undefined;
if (!org || !/^[A-Za-z0-9_-]{8,64}$/.test(org) || org === DEMO) {
  console.error("Usage: npm run db:seed -- --org <organizationId>  (the Better Auth organization ID)");
  process.exit(1);
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url || !URL.canParse(url)) {
  console.error("MIGRATION_DATABASE_URL is missing or not a URL. See .env.migrate.example.");
  process.exit(1);
}

// Row-level security (migration 0007) lets one statement see or write only the
// company in app.tenant_id, so a single INSERT ... SELECT cannot read the demo
// company and write another. The copy runs in two halves of one transaction:
// 1. as the demo company, copy its rows into temporary tables, keyed by natural keys
//    (temporary tables have no policies and vanish at COMMIT);
// 2. as the target company, insert them, looking up the new IDs by those keys.
// set_config(..., true) lasts until the end of the transaction, so each half sets it.
// (CREATE TABLE AS cannot take a $1 parameter, hence current_setting.)
const ME = "current_setting('app.tenant_id')";
const readDemo = [
  `CREATE TEMP TABLE seed_categories ON COMMIT DROP AS
     SELECT name FROM public.categories WHERE org_id = ${ME}`,
  `CREATE TEMP TABLE seed_customers ON COMMIT DROP AS
     SELECT name, email, city FROM public.customers WHERE org_id = ${ME}`,
  `CREATE TEMP TABLE seed_products ON COMMIT DROP AS
     SELECT p.name, c.name AS category, p.list_price, p.description
     FROM public.products p JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = ${ME}`,
  `CREATE TEMP TABLE seed_orders ON COMMIT DROP AS
     SELECT o.order_no, o.order_date, c.email
     FROM public.orders o JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = ${ME}`,
  `CREATE TEMP TABLE seed_items ON COMMIT DROP AS
     SELECT o.order_no, p.name AS product, i.quantity, i.unit_price
     FROM public.order_items i
     JOIN public.orders o   ON o.org_id = i.org_id AND o.order_id = i.order_id
     JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = ${ME}`,
  `CREATE TEMP TABLE seed_flat ON COMMIT DROP AS
     SELECT row_no, order_no, order_date, customer_name, customer_email, customer_city,
            product_name, category, quantity, unit_price
     FROM staging.flat_sales WHERE org_id = ${ME}`,
];
const writeMine = [
  ["categories", `INSERT INTO public.categories (org_id, name) SELECT $1, name FROM seed_categories`],
  ["customers", `INSERT INTO public.customers (org_id, name, email, city) SELECT $1, name, email, city FROM seed_customers`],
  // description (step 08): the sentence find_products searches by meaning. Its
  // embedding is not copied; `npm run embed` makes it with the company's own model.
  ["products", `INSERT INTO public.products (org_id, name, category_id, list_price, description)
     SELECT $1, s.name, mine.category_id, s.list_price, s.description
     FROM seed_products s JOIN public.categories mine ON mine.org_id = $1 AND mine.name = s.category`],
  ["orders", `INSERT INTO public.orders (org_id, order_no, order_date, customer_id)
     SELECT $1, s.order_no, s.order_date, mine.customer_id
     FROM seed_orders s JOIN public.customers mine ON mine.org_id = $1 AND mine.email = s.email`],
  ["order items", `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, my_order.order_id, my_product.product_id, s.quantity, s.unit_price
     FROM seed_items s
     JOIN public.orders   my_order   ON my_order.org_id = $1 AND my_order.order_no = s.order_no
     JOIN public.products my_product ON my_product.org_id = $1 AND my_product.name = s.product`],
  ["flat sheet rows", `INSERT INTO staging.flat_sales
       (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
        product_name, category, quantity, unit_price)
     SELECT $1, row_no, order_no, order_date, customer_name, customer_email, customer_city,
            product_name, category, quantity, unit_price
     FROM seed_flat`],
];
const setCompany = (client, company) => client.query("SELECT set_config('app.tenant_id', $1, true)", [company]);

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();
try {
  await client.query("BEGIN");
  await setCompany(client, org);
  const existing = await client.query("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [org]);
  if (existing.rows[0].n > 0) {
    await client.query("ROLLBACK");
    console.log(`Company ${org} already has ${existing.rows[0].n} orders. Nothing copied.`);
  } else {
    try {
      await setCompany(client, DEMO);
      for (const sql of readDemo) await client.query(sql);
      await setCompany(client, org);
      for (const [label, sql] of writeMine) {
        const result = await client.query(sql, [org]);
        console.log(`copied ${String(result.rowCount).padStart(4)} ${label}`);
      }
      await client.query("COMMIT");
      console.log(`Done: the demo sales now belong to company ${org} as well.`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
} catch (error) {
  console.error(`Seed failed, nothing was copied: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
