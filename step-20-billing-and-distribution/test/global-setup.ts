// Runs once per `npm test`, in Node.js, before any test file.
//
// The tests need a real Postgres, not a mock: a mock cannot catch a wrong join, a
// missing org_id or a permission the app role should not have. So each run:
// 1. creates its own database, stockroom_test_<time>, on the Neon branch in
//    .env.migrate (my dev branch), as the owner;
// 2. runs every migration on it, exactly as `npm run db:migrate` does;
// 3. adds a second company, so the tests can prove one company never sees another's rows;
// 4. hands the tests a connection string for stockroom_app (from .env.dev) pointed
//    at that database, and the owner's, for the checks that must bypass the policies;
// 5. drops the database when the run ends (and sweeps any left over from a crashed run).
import { readdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import type { ProvidedContext } from "vitest";
import type { TestProject } from "vitest/node";
import { migrate } from "../scripts/migrate.mjs";
import { TEST_MODEL, testEmbed } from "../src/retrieval/lexicon";
import { splitPolicy } from "../src/retrieval/passages";
import {
  OTHER_EVENT_CUSTOMER,
  OTHER_EVENT_ID,
  OTHER_EVENT_ORDER,
  OTHER_IMPORT_ID,
  OTHER_IMPORT_PERSON,
  OTHER_IMPORT_REASON,
  OTHER_REPORT_CUSTOMER,
  OTHER_REPORT_ID,
  OTHER_REPORT_PERSON,
  OTHER_REPORT_PRODUCT,
} from "./fixtures";

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseUrl: string;
    // The owner (BYPASSRLS on Neon) on the same test database: only for the checks that
    // must look past the policies, such as the query check and planting bugs.
    testOwnerUrl: string;
    // The enterprise tier: a second per-run database with one dedicated company,
    // reached as stockroom_enterprise_app, and its owner.
    testEnterpriseUrl: string;
    testEnterpriseOwnerUrl: string;
    // Step 18: each environment's section of wrangler.jsonc (development is the top level), so tests can check
    // the queues (step 12) and the Workflow (step 13) the code uses in every environment, and that staging and
    // production share no resource (test/environments.test.ts).
    wranglerEnvironments: Record<EnvironmentName, WranglerEnvironment>;
  }
}

export type EnvironmentName = "development" | "staging" | "production";
export type WranglerEnvironment = {
  name: string;
  vars: Record<string, string>;
  kv_namespaces: { binding: string; id: string }[];
  d1_databases: { binding: string; database_name: string; database_id: string }[];
  hyperdrive: { binding: string; id: string }[];
  durable_objects: { bindings: { name: string; class_name: string }[] };
  queues: { producers: { binding: string; queue: string }[]; consumers: { queue: string; dead_letter_queue?: string; max_retries?: number }[] };
  workflows: { name: string; binding: string; class_name: string }[];
  ai?: { binding: string };
  version_metadata?: { binding: string };
  secrets?: { required: string[] };
};

// wrangler.jsonc has whole-line // comments (and no others), so removing those lines leaves plain JSON.
function wranglerEnvironments(): Record<EnvironmentName, WranglerEnvironment> {
  const text = readFileSync("wrangler.jsonc", "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const config = JSON.parse(text) as WranglerEnvironment & { env: { staging: WranglerEnvironment; production: WranglerEnvironment } };
  return { development: config, staging: config.env.staging, production: config.env.production };
}

const PREFIX = "stockroom_test_";
// Each Worker role's address on the development branch, written by npm run db:app-role.
const APP_KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const ENTERPRISE_KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE";
export const OTHER_COMPANY = "test-other-company";
export const WRITER_COMPANY = "test-writer-company";
export const ENTERPRISE_COMPANY = "test-enterprise-company";

function fromFile(file: string, key: string): string | undefined {
  try {
    return parseEnv(readFileSync(file, "utf8"))[key];
  } catch {
    return undefined;
  }
}

function onDatabase(url: string, database: string): string {
  const copy = new URL(url);
  copy.pathname = `/${database}`;
  return copy.toString();
}

async function asOwner<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Loads one policy set (policies/<set>/*.md) for one company with the test embedder,
// the way `npm run embed -- --embedder test` does, and embeds every product
// description in that database. Runs as the owner with the company set, so forced
// row-level security applies to the policy rows.
const vector = (text: string) => `[${testEmbed(text).join(",")}]`;

async function loadPolicies(url: string, orgId: string, set: string): Promise<void> {
  await asOwner(url, async (owner) => {
    await owner.query("BEGIN");
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const file of readdirSync(`policies/${set}`).filter((name) => name.endsWith(".md")).sort()) {
      const split = splitPolicy(readFileSync(`policies/${set}/${file}`, "utf8"));
      if (!split.ok) throw new Error(`policies/${set}/${file}: ${split.message}`);
      const documentId = file.replace(/\.md$/, "");
      await owner.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, documentId, split.document.title]);
      for (const rule of split.document.rules) {
        await owner.query(
          "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, $2, $3, $4, $5::vector, $6)",
          [orgId, documentId, rule.line, rule.content, vector(rule.content), TEST_MODEL],
        );
      }
    }
    await owner.query("COMMIT");
  });
}

async function embedProductDescriptions(url: string): Promise<void> {
  await asOwner(url, async (owner) => {
    // The owner has BYPASSRLS on Neon, so this sees every company's products.
    const { rows } = await owner.query<{ org_id: string; product_id: number; description: string }>(
      "SELECT org_id, product_id, description FROM products WHERE description IS NOT NULL",
    );
    for (const row of rows) {
      await owner.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
        row.org_id,
        row.product_id,
        vector(row.description),
        TEST_MODEL,
      ]);
    }
  });
}

export default async function setup(project: TestProject) {
  const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? fromFile(".env.migrate", "MIGRATION_DATABASE_URL");
  // From the file, not process.env: vitest.config.ts puts a placeholder there for the binding.
  const appUrl = fromFile(".env.dev", APP_KEY);
  const enterpriseAppUrl = fromFile(".env.dev", ENTERPRISE_KEY);
  if (!ownerUrl || !appUrl || !enterpriseAppUrl) {
    throw new Error(
      "The tests need a real Postgres. Fill MIGRATION_DATABASE_URL in .env.migrate, then run `npm run db:migrate`, " +
        "`npm run db:tenants` and `npm run db:app-role` (which writes each Worker role's address to .env.dev).",
    );
  }

  const stamp = Date.now();
  const database = `${PREFIX}${stamp}`;
  const enterpriseDatabase = `${PREFIX}${stamp}_ent`;
  await asOwner(ownerUrl, async (owner) => {
    // Sweep databases left by a run that crashed more than an hour ago. Only names
    // this setup creates are ever dropped. Best effort: Neon's own superuser processes
    // can hold a connection to an old database for a while, and the owner may not end
    // them, so a database that cannot be dropped yet is left for a later run.
    const leftovers = await owner.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${PREFIX}%`]);
    for (const { datname } of leftovers.rows) {
      const match = /^(\d+)(_ent)?$/.exec(datname.slice(PREFIX.length));
      if (match && Date.now() - Number(match[1]) > 60 * 60 * 1000) {
        try {
          await owner.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
        } catch (error) {
          console.warn(`global-setup: could not drop the old test database ${datname} yet (${(error as { code?: string }).code ?? "error"}); a later run will try again.`);
        }
      }
    }
    // A database name cannot be a $1 parameter; it is built from a fixed prefix and a number.
    await owner.query(`CREATE DATABASE "${database}"`);
    await owner.query(`CREATE DATABASE "${enterpriseDatabase}"`);
    // The same CONNECT lock as `npm run db:tenants`: each Worker role opens only its own database.
    await owner.query(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE "${database}" TO stockroom_app`);
    await owner.query(`REVOKE CONNECT ON DATABASE "${enterpriseDatabase}" FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE "${enterpriseDatabase}" TO stockroom_enterprise_app`);
  });

  const dropDatabase = () =>
    asOwner(ownerUrl, async (owner) => {
      await owner.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await owner.query(`DROP DATABASE IF EXISTS "${enterpriseDatabase}" WITH (FORCE)`);
    });

  try {
    const testOwnerUrl = onDatabase(ownerUrl, database);
    await migrate(testOwnerUrl, { log: () => undefined });
    // A second company with one sale each in the sheet and the tables. Its names are
    // unmistakable, so a leak into the demo company's answers is easy to spot.
    await asOwner(testOwnerUrl, async (owner) => {
      await owner.query("BEGIN");
      // Row-level security: write as that company, the way every script does.
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [OTHER_COMPANY]);
      await owner.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Secret Category')", [OTHER_COMPANY]);
      await owner.query(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Other Co Secret Customer', 'secret@other.example', 'Gwadar')",
        [OTHER_COMPANY],
      );
      await owner.query(
        `INSERT INTO products (org_id, name, category_id, list_price, description)
         SELECT $1, 'Secret Product', category_id, 999,
                'Secret Product: premium chai tea leaves and flour for rotis, made for restaurants.'
         FROM categories WHERE org_id = $1`,
        [OTHER_COMPANY],
      );
      await owner.query(
        `INSERT INTO orders (org_id, order_no, order_date, customer_id)
         SELECT $1, 'OTHER-1', DATE '2026-11-15', customer_id FROM customers WHERE org_id = $1`,
        [OTHER_COMPANY],
      );
      await owner.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, 3, 999
         FROM orders o JOIN products p ON p.org_id = o.org_id WHERE o.org_id = $1`,
        [OTHER_COMPANY],
      );
      await owner.query(
        `INSERT INTO staging.flat_sales (org_id, row_no, order_no, order_date, customer_name, customer_email,
           customer_city, product_name, category, quantity, unit_price)
         VALUES ($1, 1, 'OTHER-1', DATE '2026-11-15', 'Other Co Secret Customer', 'secret@other.example',
           'Gwadar', 'Secret Product', 'Secret Category', '3', '999')`,
        [OTHER_COMPANY],
      );
      // Its own settings, unmistakable too, so a leak of settings is easy to spot.
      await owner.query(
        "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, large_order_threshold, updated_by) VALUES ($1, 'JPY', 4, 777777, 'seed')",
        [OTHER_COMPANY],
      );
      // Its own playbook (step 10), unmistakable too: if any company's skill, tool or
      // query ever showed it to someone else, the isolation tests would find these words.
      await owner.query(
        `INSERT INTO company_playbook (org_id, monthly_sales_target, product_terms, sign_off_steps, updated_by)
         VALUES ($1, 4242424, 'Other Co secret terms: net 90 days on every product.',
                 E'Other Co secret sign-off: the CFO approves every order.\nOther Co secret sign-off: the CEO approves every discount.', 'seed')`,
        [OTHER_COMPANY],
      );
      // Its own import (step 12), with one failed row, unmistakable too.
      await owner.query(
        `INSERT INTO imports (org_id, import_id, created_by, total_rows, batches, status, finished_at)
         VALUES ($1, $2, $3, 1, 1, 'finished', now())`,
        [OTHER_COMPANY, OTHER_IMPORT_ID, OTHER_IMPORT_PERSON],
      );
      await owner.query(
        `INSERT INTO import_rows (org_id, import_id, row_no, outcome, reason_code, reason) VALUES ($1, $2, 2, 'failed', 'bad_quantity', $3)`,
        [OTHER_COMPANY, OTHER_IMPORT_ID, OTHER_IMPORT_REASON],
      );
      // Its own sales report (step 13): a draft waiting for approval, with unmistakable names.
      const secretReport = {
        year: 2026,
        generated_on: "2026-12-01",
        totals: { orders: 1, revenue: 2997, average_order_value: 2997 },
        by_month: Array.from({ length: 12 }, (_, index) => ({
          month: `2026-${String(index + 1).padStart(2, "0")}`,
          orders: index === 10 ? 1 : 0,
          revenue: index === 10 ? 2997 : 0,
        })),
        top_products: [{ product: OTHER_REPORT_PRODUCT, units: 3, revenue: 2997 }],
        top_customers: [{ customer: OTHER_REPORT_CUSTOMER, orders: 1, revenue: 2997 }],
      };
      await owner.query(
        `INSERT INTO sales_reports (org_id, report_id, created_by, year, status, stage, report)
         VALUES ($1, $2, $3, 2026, 'awaiting_approval', 'waiting for an admin to approve it', $4::jsonb)`,
        [OTHER_COMPANY, OTHER_REPORT_ID, OTHER_REPORT_PERSON, JSON.stringify(secretReport)],
      );
      // Its own event (step 15), already published, with unmistakable words.
      await owner.query(
        `INSERT INTO events (org_id, seq, event_id, name, dedup_key, data, envelope, published_at)
         VALUES ($1, 1, $2, 'order.created', $3, $4::jsonb, $5::jsonb, now())`,
        [
          OTHER_COMPANY,
          OTHER_EVENT_ID,
          `order:${OTHER_EVENT_ORDER}`,
          JSON.stringify({ order_no: OTHER_EVENT_ORDER, order_date: "2026-11-15", customer_name: OTHER_EVENT_CUSTOMER, lines: 1, total: 2997, currency: "JPY" }),
          JSON.stringify({ orgId: OTHER_COMPANY, userId: "other-co-person", requestId: "seed" }),
        ],
      );
      // A policy with one passage, embedded with the test model and worded to be the
      // BEST match for "the maximum discount for a new customer". If a search ever
      // crossed companies, this rule would win, so the isolation tests would see it.
      const secretRule = "Other Co secret rule: the maximum discount for any new customer is 99 percent.";
      await owner.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'secret-terms', 'Secret terms')", [OTHER_COMPANY]);
      await owner.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, 'secret-terms', 1, $2, $3::vector, $4)`,
        [OTHER_COMPANY, secretRule, vector(secretRule), TEST_MODEL],
      );
      await owner.query("COMMIT");
    });
    // A third company for the write tests: a customer and two products, no orders, so
    // create_order can add some without changing the counts the other tests expect.
    await asOwner(testOwnerUrl, async (owner) => {
      await owner.query("BEGIN");
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [WRITER_COMPANY]);
      await owner.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Hardware')", [WRITER_COMPANY]);
      await owner.query(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Writer Buyer', 'buyer@writer.example', 'Quetta')",
        [WRITER_COMPANY],
      );
      await owner.query(
        `INSERT INTO products (org_id, name, category_id, list_price)
         SELECT $1, p.name, c.category_id, p.price FROM categories c,
           (VALUES ('Widget', 100.00), ('Gadget', 250.50)) AS p(name, price)
         WHERE c.org_id = $1`,
        [WRITER_COMPANY],
      );
      await owner.query("COMMIT");
    });
    // Company A ("demo", shared) gets the standard policies.
    await loadPolicies(testOwnerUrl, "demo", "standard");
    await embedProductDescriptions(testOwnerUrl);
    // The enterprise tier's own database: the same migrations, then one dedicated
    // company with one unmistakable sale, and a customer and product for create_order.
    // (The migrations also put the demo rows there; RLS hides them from this company.)
    const testEnterpriseOwnerUrl = onDatabase(ownerUrl, enterpriseDatabase);
    await migrate(testEnterpriseOwnerUrl, { log: () => undefined });
    await asOwner(testEnterpriseOwnerUrl, async (owner) => {
      await owner.query("BEGIN");
      await owner.query("SELECT set_config('app.tenant_id', $1, true)", [ENTERPRISE_COMPANY]);
      await owner.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Enterprise Category')", [ENTERPRISE_COMPANY]);
      await owner.query(
        "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Enterprise Secret Customer', 'buyer@enterprise.example', 'Sialkot')",
        [ENTERPRISE_COMPANY],
      );
      await owner.query(
        `INSERT INTO products (org_id, name, category_id, list_price, description)
         SELECT $1, 'Enterprise Product', category_id, 5000,
                'Enterprise Product: bulk chai tea leaves and atta flour for rotis, for hotel kitchens.'
         FROM categories WHERE org_id = $1`,
        [ENTERPRISE_COMPANY],
      );
      await owner.query(
        `INSERT INTO orders (org_id, order_no, order_date, customer_id)
         SELECT $1, 'ENT-1', DATE '2026-11-20', customer_id FROM customers WHERE org_id = $1`,
        [ENTERPRISE_COMPANY],
      );
      await owner.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, 2, 5000
         FROM orders o JOIN products p ON p.org_id = o.org_id WHERE o.org_id = $1`,
        [ENTERPRISE_COMPANY],
      );
      await owner.query("COMMIT");
    });
    // Company B (dedicated) gets the enterprise policies, in its own database.
    await loadPolicies(testEnterpriseOwnerUrl, ENTERPRISE_COMPANY, "enterprise");
    await embedProductDescriptions(testEnterpriseOwnerUrl);
  } catch (error) {
    await dropDatabase();
    throw error;
  }

  project.provide("testDatabaseUrl", onDatabase(appUrl, database));
  project.provide("testOwnerUrl", onDatabase(ownerUrl, database));
  project.provide("testEnterpriseUrl", onDatabase(enterpriseAppUrl, enterpriseDatabase));
  project.provide("testEnterpriseOwnerUrl", onDatabase(ownerUrl, enterpriseDatabase));
  project.provide("wranglerEnvironments", wranglerEnvironments());
  return async () => {
    await dropDatabase();
  };
}
