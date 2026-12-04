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

const steps = [
  ["categories", `INSERT INTO public.categories (org_id, name)
     SELECT $1, name FROM public.categories WHERE org_id = $2`],
  ["customers", `INSERT INTO public.customers (org_id, name, email, city)
     SELECT $1, name, email, city FROM public.customers WHERE org_id = $2`],
  ["products", `INSERT INTO public.products (org_id, name, category_id, list_price)
     SELECT $1, p.name, mine.category_id, p.list_price
     FROM public.products p
     JOIN public.categories c    ON c.org_id = p.org_id AND c.category_id = p.category_id
     JOIN public.categories mine ON mine.org_id = $1 AND mine.name = c.name
     WHERE p.org_id = $2`],
  ["orders", `INSERT INTO public.orders (org_id, order_no, order_date, customer_id)
     SELECT $1, o.order_no, o.order_date, mine.customer_id
     FROM public.orders o
     JOIN public.customers c    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     JOIN public.customers mine ON mine.org_id = $1 AND mine.email = c.email
     WHERE o.org_id = $2`],
  ["order items", `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, my_order.order_id, my_product.product_id, i.quantity, i.unit_price
     FROM public.order_items i
     JOIN public.orders   o          ON o.org_id = i.org_id AND o.order_id = i.order_id
     JOIN public.orders   my_order   ON my_order.org_id = $1 AND my_order.order_no = o.order_no
     JOIN public.products p          ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN public.products my_product ON my_product.org_id = $1 AND my_product.name = p.name
     WHERE i.org_id = $2`],
  ["flat sheet rows", `INSERT INTO staging.flat_sales
       (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
        product_name, category, quantity, unit_price)
     SELECT $1, row_no, order_no, order_date, customer_name, customer_email, customer_city,
            product_name, category, quantity, unit_price
     FROM staging.flat_sales WHERE org_id = $2`],
];

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();
try {
  const existing = await client.query("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [org]);
  if (existing.rows[0].n > 0) {
    console.log(`Company ${org} already has ${existing.rows[0].n} orders. Nothing copied.`);
  } else {
    await client.query("BEGIN");
    try {
      for (const [label, sql] of steps) {
        const result = await client.query(sql, [org, DEMO]);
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
