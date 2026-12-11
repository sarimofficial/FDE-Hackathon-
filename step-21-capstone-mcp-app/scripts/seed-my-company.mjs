// Gives one real company the demo inventory (three suppliers, eight products, a month of stock movements and three
// purchase orders), so a signed-in user of that company has something to look at and demo:
//
//   npm run db:seed -- --org <organizationId>             development branch (.env.migrate)
//   npm run db:seed:deploy -- --org <organizationId>      production branch (.env.migrate.deploy)
//
// The organization ID is the company's ID in Better Auth (the D1 "organization" table); it is the org_id claim in
// that user's access token. A company that already has products is left alone, so running it twice changes nothing.
//
// The data is the same as the tests' demo company (test/fixtures.ts), written the same way (test/seed.ts: one
// transaction, the company set with set_config, stock reached through movements). Node 24 runs those two TypeScript
// files directly, since they use only types that can be stripped. One difference: the tests plant a prompt injection
// in a supplier's notes, and a real company gets an ordinary note instead.
import pg from "pg";
import { DEMO } from "../test/fixtures.ts";
import { seedCompany } from "../test/seed.ts";

const index = process.argv.indexOf("--org");
const org = index > -1 ? process.argv[index + 1] : undefined;
if (!org || !/^[A-Za-z0-9_-]{8,64}$/.test(org) || org === "demo") {
  console.error("Usage: npm run db:seed -- --org <organizationId>  (the Better Auth organization ID)");
  process.exit(1);
}
const url = process.env.MIGRATION_DATABASE_URL;
// URL.canParse never throws, so a bad value (which may hold a password) is never printed.
if (!url || !URL.canParse(url)) {
  console.error("MIGRATION_DATABASE_URL is missing or not a URL. See .env.migrate.example.");
  process.exit(1);
}

const seed = {
  ...DEMO,
  suppliers: DEMO.suppliers.map((supplier) =>
    supplier.notes ? { ...supplier, notes: "Delivers Tuesdays and Fridays. Call before 11 am for next-day delivery." } : supplier,
  ),
};

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();
try {
  // Row-level security is forced, so even the owner must set the company to see its rows.
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const existing = await client.query("SELECT count(*)::int AS n FROM public.products WHERE org_id = $1", [org]);
  await client.query("COMMIT");
  if (existing.rows[0].n > 0) {
    console.log(`Company ${org} already has ${existing.rows[0].n} products. Nothing added.`);
  } else {
    await seedCompany((sql, params) => client.query(sql, params), org, seed);
    console.log(
      `Done: company ${org} now has ${seed.suppliers.length} suppliers, ${seed.products.length} products and ` +
        `${seed.purchase_orders.length} purchase orders.`,
    );
  }
} catch (error) {
  console.error(`Seed failed, nothing was added: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
