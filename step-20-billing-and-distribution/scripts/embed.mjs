// Loads a set of sales policies for one company: splits each document into one
// passage per rule, embeds the passages, and replaces that company's copy of each
// document. It also embeds the company's product descriptions (for find_products).
//
//   npm run embed -- --org <orgId> --set standard|enterprise [--embedder real|test] [--database <name>]
//   npm run embed:deploy -- ...          (production branch, .env.migrate.deploy)
//
// It runs on your machine as the database owner, with the company set for each
// transaction exactly like the Worker (forced row-level security applies), and
// calls Workers AI over its REST API with WORKERS_AI_API_TOKEN from .env.ai. That
// name is deliberate: Wrangler reads CLOUDFLARE_API_TOKEN for deploys, and a
// Workers-AI-only token there would break `wrangler deploy`. Nothing secret is
// printed.
//
// Which database? The tenant registry decides, as it does for the Worker: the
// company's row in D1's `tenant` table names its binding (no row: shared), and
// scripts/tenant-databases.mjs maps the binding to a database. --database overrides
// it, for companies that exist only on the development branch.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ownerUrlFromEnv } from "./app-role-lib.mjs";
import { ALL, onDatabase, SHARED } from "./tenant-databases.mjs";
import { DIMENSIONS, embedderFor, fail } from "./embedders.mjs";
import { splitPolicy } from "../src/retrieval/passages.ts";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

// Step 18: the tenant registry is in each environment's own D1 database.
const WORKER_ENV = arg("worker-env", "production");
const AUTH_DATABASES = { staging: "learn-mcp-step-20-staging-auth", production: "learn-mcp-step-20-auth" };
const AUTH_DATABASE = AUTH_DATABASES[WORKER_ENV];
if (!AUTH_DATABASE) {
  console.error("--worker-env must be staging or production.");
  process.exit(1);
}

const envFile = arg("env", ".env.migrate");
const orgId = arg("org");
const set = arg("set");
if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) fail("Give the company with --org <orgId> (letters, digits, - and _).");
if (!set || !/^[a-z0-9-]+$/.test(set)) fail("Give the policy set with --set standard or --set enterprise.");
// The same embedders as scripts/eval-retrieval.mjs (scripts/embedders.mjs).
const embedder = embedderFor(arg("embedder", "real"));

// --- Which database ---------------------------------------------------------------
function databaseFromRegistry() {
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  // orgId passed the strict pattern above, so it is safe inside the quotes.
  const sql = `SELECT tier, databaseBinding FROM tenant WHERE organizationId = '${orgId}'`;
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", AUTH_DATABASE, "--remote", "--env", WORKER_ENV, "--json", "--command", sql], {
    encoding: "utf8",
    shell: false,
    // .env.ai's CLOUDFLARE_ACCOUNT_ID is the Workers AI account, not this Worker's: Wrangler must not use it.
    env: wranglerEnv(),
  });
  if (result.status !== 0) fail(`Could not read the tenant registry:\n${result.stderr}`);
  const row = JSON.parse(result.stdout)[0]?.results?.[0];
  if (!row) return SHARED.database;
  const tenant = ALL.find((t) => t.binding === row.databaseBinding);
  if (!tenant) fail(`The registry names ${row.databaseBinding}, which scripts/tenant-databases.mjs does not know.`);
  return tenant.database;
}
const database = arg("database") ?? databaseFromRegistry();
if (!ALL.some((t) => t.database === database)) fail(`Unknown database ${database}.`);

// --- Embedding --------------------------------------------------------------------
// embedder.embed checks the count and every vector (scripts/embedders.mjs).
async function embed(texts) {
  return { model: embedder.model, vectors: await embedder.embed(texts) };
}

const literal = (vector) => `[${vector.join(",")}]`;

// --- Load -------------------------------------------------------------------------
const folder = new URL(`../policies/${set}/`, import.meta.url);
let files;
try {
  files = readdirSync(folder).filter((f) => f.endsWith(".md")).sort();
} catch {
  fail(`No policy set "${set}" in policies/.`);
}

const client = new pg.Client({ connectionString: onDatabase(ownerUrlFromEnv(envFile), database).toString() });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();

async function asCompany(work) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

try {
  let passages = 0;
  let model = "";
  for (const file of files) {
    const documentId = file.replace(/\.md$/, "");
    const split = splitPolicy(readFileSync(new URL(file, folder), "utf8"));
    if (!split.ok) fail(`${set}/${file}: ${split.message}`);
    const texts = split.document.rules.map((r) => r.content);
    const embedded = await embed(texts);
    model = embedded.model;
    // Replace the document in one transaction: deleting it removes its passages too
    // (ON DELETE CASCADE), so no old rule can outlive the new version.
    await asCompany(async () => {
      await client.query("DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
      await client.query("INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [
        orgId,
        documentId,
        split.document.title,
      ]);
      for (const [i, rule] of split.document.rules.entries()) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
           VALUES ($1, $2, $3, $4, $5::vector, $6)`,
          [orgId, documentId, rule.line, rule.content, literal(embedded.vectors[i]), embedded.model],
        );
      }
    });
    passages += texts.length;
    console.log(`  ${documentId}: "${split.document.title}", ${texts.length} passages`);
  }

  // Product descriptions, for find_products.
  const products = await asCompany(async () =>
    (await client.query("SELECT product_id, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id", [orgId])).rows,
  );
  if (products.length > 0) {
    const texts = products.map((p) => p.description);
    const embedded = await embed(texts);
    await asCompany(async () => {
      for (const [i, product] of products.entries()) {
        await client.query(
          "UPDATE public.products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
          [orgId, product.product_id, literal(embedded.vectors[i]), embedded.model],
        );
      }
    });
  }
  console.log(
    `Done: ${files.length} documents, ${passages} passages and ${products.length} product descriptions for ${orgId} in ${database}, embedded with ${model || "(none)"} (${DIMENSIONS} numbers each).`,
  );
} finally {
  await client.end();
}

// The environment for Wrangler: everything except .env.ai's CLOUDFLARE_ACCOUNT_ID (the Workers AI account).
function wranglerEnv() {
  const copy = { ...process.env };
  delete copy.CLOUDFLARE_ACCOUNT_ID;
  return copy;
}
