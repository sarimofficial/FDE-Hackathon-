// Search by words beside search by meaning (book lesson 19.14), on the product-code
// questions in evals/retrieval.json ("productCodes"). A question like "the 900g
// pack" names a token, not a meaning: Postgres full-text search matches the token,
// while an embedding of "900g" may land anywhere. Hybrid search merges both ranked
// lists with reciprocal rank fusion (RRF): each product scores the sum of
// 1 / (60 + its place) over the lists it appears in.
//
//   npm run compare:search -- --embedder real|test [--org demo] [--database neondb]
//
// Read-only. It runs as the database owner with the company set for the transaction,
// so forced row-level security applies, and every query also filters org_id itself.
// The product descriptions are embedded here, in memory, with the chosen embedder,
// so the comparison does not depend on what `npm run embed` last stored.
import { readFileSync } from "node:fs";
import pg from "pg";
import { ownerUrlFromEnv } from "./app-role-lib.mjs";
import { cosine, embedderFor, fail } from "./embedders.mjs";
import { ALL, onDatabase } from "./tenant-databases.mjs";
import { THRESHOLDS } from "../src/retrieval/thresholds.ts";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const embedder = embedderFor(arg("embedder", "test"));
const orgId = arg("org", "demo");
const database = arg("database", "neondb");
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) fail("--org takes letters, digits, - and _.");
if (!ALL.some((t) => t.database === database)) fail(`Unknown database ${database}.`);
const threshold = THRESHOLDS[embedder.model]?.products ?? fail(`No threshold for ${embedder.model}.`);
const K = 60; // the usual RRF constant
const TOP = 3;

const { questions } = JSON.parse(readFileSync(new URL("../evals/retrieval.json", import.meta.url), "utf8")).productCodes;

// Full-text search over name and description. 'english' drops words like "the" and
// "do"; the terms are OR-ed, so one matching token is enough, and ts_rank puts
// products matching more of them first.
const WORDS_SQL = `
  WITH q AS (SELECT replace(plainto_tsquery('english', $2)::text, '&', '|')::tsquery AS query)
  SELECT p.name, ts_rank(to_tsvector('english', p.name || ' ' || coalesce(p.description, '')), q.query) AS rank
  FROM public.products p, q
  WHERE p.org_id = $1 AND q.query::text <> ''
    AND to_tsvector('english', p.name || ' ' || coalesce(p.description, '')) @@ q.query
  ORDER BY rank DESC, p.name
  LIMIT 5`;

const client = new pg.Client({ connectionString: onDatabase(ownerUrlFromEnv(".env.migrate"), database).toString() });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();

async function asCompany(work) {
  await client.query("BEGIN READ ONLY");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await work();
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

try {
  const products = await asCompany(
    async () => (await client.query("SELECT name, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL ORDER BY name", [orgId])).rows,
  );
  if (products.length === 0) fail(`${orgId} has no product descriptions in ${database}.`);
  const productVectors = await embedder.embed(products.map((p) => p.description));
  const questionVectors = await embedder.embed(questions.map((q) => q.question));

  const place = (list, name) => {
    const i = list.indexOf(name);
    return i < 0 ? "-" : String(i + 1);
  };
  const totals = { words: 0, meaning: 0, hybrid: 0 };

  console.log(`Company ${orgId} in ${database}; model ${embedder.model}, product threshold ${threshold}; place of the right product (top ${TOP} counts)\n`);
  for (const [i, q] of questions.entries()) {
    const words = await asCompany(async () => (await client.query(WORDS_SQL, [orgId, q.question])).rows.map((r) => r.name));
    // Meaning, with the same threshold find_products applies.
    const meaning = products
      .map((p, j) => ({ name: p.name, similarity: cosine(questionVectors[i], productVectors[j]) }))
      .filter((p) => p.similarity >= threshold)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 5)
      .map((p) => p.name);
    const fused = new Map();
    for (const list of [words, meaning]) list.forEach((name, rank) => fused.set(name, (fused.get(name) ?? 0) + 1 / (K + rank + 1)));
    const hybrid = [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);

    for (const [method, list] of Object.entries({ words, meaning, hybrid })) {
      const p = list.indexOf(q.expect);
      if (p >= 0 && p < TOP) totals[method]++;
    }
    console.log(`"${q.question}" (expect ${q.expect})`);
    console.log(`  words   place ${place(words, q.expect)}: ${words.slice(0, TOP).join(", ") || "(nothing)"}`);
    console.log(`  meaning place ${place(meaning, q.expect)}: ${meaning.slice(0, TOP).join(", ") || "(abstained)"}`);
    console.log(`  hybrid  place ${place(hybrid, q.expect)}: ${hybrid.slice(0, TOP).join(", ") || "(nothing)"}`);
  }
  const n = questions.length;
  console.log(`\nRight product in the top ${TOP}: words ${totals.words}/${n}, meaning ${totals.meaning}/${n}, hybrid ${totals.hybrid}/${n}`);
} finally {
  await client.end();
}
