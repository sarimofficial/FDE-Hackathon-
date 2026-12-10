-- 0010: HNSW indexes for search by meaning (step 08, prompt 8).
--
-- What `npm run explain:search` measured on the development branch (9 Dec 2026,
-- pgvector 0.8.7; full output in NOTES.md):
--
-- - Today each company has about 16 passages. A search is a Seq Scan plus a top-N
--   sort, about 10 ms in all, and no index changes that.
-- - Every search filters by company first, and both primary keys,
--   policy_passages (org_id, document_id, line) and products (org_id, product_id),
--   start with org_id. So Postgres reads only that company's rows through the
--   B-tree and ranks them exactly: 1.1 ms for 200 passages in a 10,000-row lab
--   table. With an HNSW index present, the planner still chose this exact path.
-- - HNSW pays off for a search across MANY rows: the whole 10,000-row table took
--   42 ms exact and 8 ms with HNSW. For us that means one company with many thousands
--   of passages (exact ranking costs about 4 ms per 1,000 rows).
-- - The danger is shared tables. HNSW finds the 40 nearest rows (hnsw.ef_search)
--   across all companies and only THEN applies the company filter. In the lab, a
--   company holding 2% of the rows got 1 of 3 rows back. src/policies.ts therefore
--   sets hnsw.iterative_scan = strict_order for each search (pgvector 0.8+), which
--   keeps scanning until enough of the company's rows are found (3 of 3 in the lab).
--
-- So the index is a safety net for the day one company's documents grow large. It is
-- not a speed-up for today's data. It costs storage (about 7.8 MB per 1,000 vectors
-- in the lab, more than the table's 5.5 MB) and makes every insert a little slower.
-- If one company ever holds most of the rows, the pgvector README's advice for
-- tenants is list partitioning by org_id, not one shared index.
--
-- vector_cosine_ops matches the <=> operator every search orders by. An index built
-- for another operator would never be used.

CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

-- description_embedding is NULL until `npm run embed` fills it; HNSW skips NULLs.
CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
