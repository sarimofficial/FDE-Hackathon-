// Does a search by meaning use an index, and when does a vector index start to
// matter? (step 08, prompt 8; book lesson 19.14; pgvector README "Filtering" and
// "Multitenancy").
//
//   npm run explain:search                       (development branch, .env.migrate)
//   npm run explain:search -- --companies 50 --per-company 200
//
// Part 1 runs EXPLAIN ANALYZE on the Worker's real policy search (the same SQL as
// POLICY_SEARCH_SQL in src/policies.ts) for the demo company, with the company set
// for the transaction. It runs as the owner (see below), but the index and sort
// choices are the ones production gets.
//
// Part 2 is a lab in a TEMPORARY table shaped like policy_passages: random vectors
// for many companies, timed with and without an HNSW index. A temporary table lives
// only in this connection and is gone when it closes; no real table is touched.
//
// Nothing secret is printed.
import pg from "pg";
import { APP_ROLE, ownerUrlFromEnv } from "./app-role-lib.mjs"; // APP_ROLE: named in a comment below
import { TEST_MODEL, testEmbed } from "../src/retrieval/lexicon.ts";
import { onDatabase } from "./tenant-databases.mjs";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}
const COMPANIES = Number(arg("companies", 50));
const PER_COMPANY = Number(arg("per-company", 200));
if (!(COMPANIES >= 1 && COMPANIES <= 200 && PER_COMPANY >= 1 && PER_COMPANY <= 2000)) {
  console.error("--companies 1..200 and --per-company 1..2000");
  process.exit(1);
}

// The Worker's query, kept identical to POLICY_SEARCH_SQL in src/policies.ts.
const POLICY_SEARCH_SQL = `SELECT p.document_id AS document, d.title, p.line, p.content AS text,
         round((1 - (p.embedding <=> $2::vector))::numeric, 4)::float8 AS similarity
  FROM public.policy_passages p
  JOIN public.policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1 AND p.embedding_model = $3
  ORDER BY p.embedding <=> $2::vector
  LIMIT $4`;

const literal = (v) => `[${v.join(",")}]`;
const client = new pg.Client({ connectionString: onDatabase(ownerUrlFromEnv(".env.migrate"), "neondb").toString() });
client.on("error", (error) => console.error("Postgres connection error:", error.message));
await client.connect();

async function explain(sql, params) {
  const { rows } = await client.query(`EXPLAIN (ANALYZE, COSTS OFF, SUMMARY ON) ${sql}`, params);
  return rows.map((r) => r["QUERY PLAN"]);
}
// A plan prints the whole 1,024-number question vector; shorten it.
const shorten = (line) => line.replace(/'\[[^\]]{60,}\]'/g, (v) => `${v.slice(0, 30)}…]'`);
const show = (title, lines) => console.log(`\n--- ${title}\n${lines.map((l) => `    ${shorten(l)}`).join("\n")}`);
const ms = (lines) => Number(/Execution Time: ([\d.]+) ms/.exec(lines.join("\n"))?.[1] ?? NaN);

try {
  const { rows: version } = await client.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
  console.log(`pgvector ${version[0]?.extversion ?? "(not installed)"}`);

  // --- Part 1: the real query, as the Worker runs it ---------------------------------
  const question = literal(testEmbed("What is the maximum discount for a new customer?"));
  await client.query("BEGIN");
  try {
    // Run as the owner: Neon does not let the owner SET ROLE to ${APP_ROLE}. The owner
    // has BYPASSRLS, so the plan lacks the RLS filter the Worker's role gets, but the
    // shape (which index, which sort) is the same because the query filters org_id
    // itself.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["demo"]);
    const { rows: count } = await client.query("SELECT count(*)::int AS n FROM public.policy_passages");
    show(
      `Part 1: the Worker's policy search for "demo" (as the owner; ${count[0].n} passages in the table, all companies)`,
      await explain(POLICY_SEARCH_SQL, ["demo", question, TEST_MODEL, 3]),
    );
  } finally {
    await client.query("ROLLBACK");
  }

  // --- Part 2: the lab ---------------------------------------------------------------
  const total = COMPANIES * PER_COMPANY;
  console.log(`\nPart 2: lab table, ${COMPANIES} companies x ${PER_COMPANY} passages = ${total} random 1,024-number vectors`);
  await client.query("SET maintenance_work_mem = '256MB'");
  await client.query(`CREATE TEMP TABLE lab_passages (
    org_id text NOT NULL, document_id text NOT NULL, line int NOT NULL,
    content text NOT NULL, embedding vector(1024) NOT NULL,
    PRIMARY KEY (org_id, document_id, line))`);
  // Each row gets its own random vector (the subquery's WHERE refers to the row, so
  // Postgres runs it per row). Content is a typical rule length (~110 characters).
  let t = Date.now();
  await client.query(
    `INSERT INTO lab_passages
     SELECT 'org-' || c, 'doc-' || (i % 5), i,
            repeat('A typical one-sentence policy rule. ', 3),
            (SELECT array_agg(random() - 0.5)::vector(1024) FROM generate_series(1, 1024) WHERE i IS NOT NULL)
     FROM generate_series(1, $1::int) c, generate_series(1, $2::int) i`,
    [COMPANIES, PER_COMPANY],
  );
  await client.query("ANALYZE lab_passages");
  console.log(`  loaded in ${((Date.now() - t) / 1000).toFixed(1)} s`);

  const q = literal(Array.from({ length: 1024 }, () => Math.random() - 0.5));
  const ONE_COMPANY = `SELECT line FROM lab_passages WHERE org_id = 'org-7' ORDER BY embedding <=> $1::vector LIMIT 3`;
  const ALL_COMPANIES = `SELECT line FROM lab_passages ORDER BY embedding <=> $1::vector LIMIT 3`;

  const a = await explain(ONE_COMPANY, [q]);
  show("A. one company, no vector index (exact)", a);
  const b = await explain(ALL_COMPANIES, [q]);
  show("B. whole table, no vector index (exact)", b);

  t = Date.now();
  await client.query("CREATE INDEX lab_hnsw ON lab_passages USING hnsw (embedding vector_cosine_ops)");
  const buildSeconds = (Date.now() - t) / 1000;
  await client.query("ANALYZE lab_passages");
  console.log(`\n  HNSW index built in ${buildSeconds.toFixed(1)} s`);

  const c = await explain(ALL_COMPANIES, [q]);
  show("C. whole table, with HNSW (approximate)", c);
  const d = await explain(ONE_COMPANY, [q]);
  show("D. one company, with HNSW present: what the planner picks", d);

  // Force the HNSW path for one company, to see the post-filter problem the pgvector
  // README warns about: the index finds ef_search (40) nearest overall, THEN the
  // company filter runs, so a company holding 2% of rows gets few or no rows back.
  const rowsBack = async (iterative) => {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      // Hide the primary key from this query so only the HNSW path remains.
      await client.query("SET LOCAL enable_indexonlyscan = off");
      await client.query(`SET LOCAL hnsw.iterative_scan = ${iterative}`);
      const plan = await explain(ONE_COMPANY.replace("WHERE org_id", "WHERE org_id || '' "), [q]);
      const { rows } = await client.query(ONE_COMPANY.replace("WHERE org_id", "WHERE org_id || '' "), [q]);
      return { plan, rows: rows.length };
    } finally {
      await client.query("ROLLBACK");
    }
  };
  const off = await rowsBack("off");
  show(`E. one company forced through HNSW, iterative scan off: ${off.rows} of 3 rows returned`, off.plan);
  const strict = await rowsBack("strict_order");
  show(`F. same, hnsw.iterative_scan = strict_order: ${strict.rows} of 3 rows returned`, strict.plan);

  // Sizes, per 1,000 passages.
  const { rows: size } = await client.query(`SELECT pg_table_size('lab_passages') AS heap,
           pg_relation_size('lab_hnsw') AS hnsw,
           pg_indexes_size('lab_passages') - pg_relation_size('lab_hnsw') AS btree`);
  const per1000 = (bytes) => `${((Number(bytes) / total) * 1000 / 1024 / 1024).toFixed(2)} MB`;
  console.log(`\nSizes per 1,000 passages: table (with TOAST) ${per1000(size[0].heap)}, HNSW index ${per1000(size[0].hnsw)}, primary key ${per1000(size[0].btree)}`);
  console.log(`Times: A one company exact ${ms(a)} ms | B whole table exact ${ms(b)} ms | C whole table HNSW ${ms(c)} ms | D one company (planner's choice) ${ms(d)} ms`);
} finally {
  await client.end();
}
