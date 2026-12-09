# Step 08: Search by meaning with pgvector, my notes

**Live MCP URL:** https://learn-mcp-step-08.mrsarimofficial.workers.dev/mcp

The step 07 server, copied as `learn-mcp-step-08`, can now answer from each company's own sales policies. It searches by meaning with pgvector in the same Neon tables, under the same forced row-level security, and cites the document and line. When nothing is close enough, it abstains instead of guessing.

## What was built (prompts 1 to 7)

| Piece | Where |
| --- | --- |
| Migration `0009_policy_search.sql`: the `vector` extension, `policy_documents` and `policy_passages` (one row per rule, `vector(1024)` plus the model name), product descriptions with their embedding. RLS is forced on both new tables | `db/migrations/` |
| Embeddings: bge-m3 on Workers AI (`@cf/baai/bge-m3`) through the `AI` binding, plus the offline test embedder `test-lexicon-v2` for tests and CI. A question is never compared with passages from another model | `src/embeddings.ts`, `src/retrieval/lexicon.ts` |
| One passage per numbered rule, shared by the Worker and the scripts | `src/retrieval/passages.ts` |
| Thresholds per model, in one file read by both the tools and the eval | `src/retrieval/thresholds.ts` |
| Tools (15 in all): `search_sales_policy` (cites or abstains), `find_products` (by meaning), `add_policy_document` (admin only; replaces one document in one transaction) | `src/server.ts`, `src/policies.ts` |
| Policy sets: `standard` (new customer at most 10%, maximum 15%) and `enterprise` (5% and 8%) | `policies/` |
| `npm run embed` loads a set for one company into its own database (shared or dedicated, through the tenant registry) | `scripts/embed.mjs` |
| `npm run eval:retrieval` and `npm run compare:search` | `scripts/eval-retrieval.mjs`, `scripts/compare-search.mjs`, `evals/retrieval.json` |
| Migration `0010_vector_indexes.sql`: HNSW (`vector_cosine_ops`) on passages and product descriptions; searches set `hnsw.iterative_scan = strict_order` | `db/migrations/`, `src/policies.ts` |
| `npm run explain:search`: EXPLAIN on the real query plus the HNSW lab | `scripts/explain-search.mjs` |
| CI: the question set with the test embedder on every push that touches step 08; no secrets | `.github/workflows/step-08-retrieval.yml` |

## Tests

`npm test` on `step-08-dev`: **152 of 152 pass** (11 files, 9 Dec 2026), typecheck clean. New in step 08:
- `test/search.test.ts`: citations, synonyms, abstaining, the model check, `find_products`.
- `test/tenancy/policy-isolation.test.ts`: the same question gives each company its own rule, also with forged company arguments; no company set returns 0 rows; inserting another company's passage is refused.
- `test/policy-admin.test.ts`: a member gets 403 before any embedding; replacement is whole and idempotent and never touches another company's document; size limits; a failed embedding keeps the old version.
- `test/retrieval-eval.test.ts`: the twelve questions through the real tool and both databases.

## Retrieval question set

`evals/retrieval.json`: twelve questions, six per policy set, worded the way a salesperson asks. Five per set have an expected document and line; one per set is off-topic and must abstain. The pass mark is 10/10 found in the top three and 2/2 abstained.

| Run | Model | Threshold | Found in top 3 | Abstained | Lowest right answer | Highest off-topic |
| --- | --- | --- | --- | --- | --- | --- |
| 9 Dec | bge-m3 | 0.5 (book's start) | 10/10 | 2/2 | 0.682 | 0.476 |
| 9 Dec | bge-m3 | **0.55 (chosen)** | **10/10** | **2/2** | 0.682 | 0.476 |
| 9 Dec | test-lexicon-v2 | 0.3 | 9/10 | 2/2 | 0.291 | 0.037 |
| 9 Dec | test-lexicon-v2 | 0.2 (chosen for CI) | 10/10 | 2/2 | 0.291 | 0.037 |
| 9 Dec | test-lexicon-v2, whole-document split | 0.2 | 0/10 | 2/2 | | |

**Threshold chosen for bge-m3: 0.55.** At 0.5 the off-topic "warehouse open on Sunday" question was only 0.024 below the line. 0.6 and 0.65 also passed, but real questions are fuzzier than these twelve, so 0.55 leaves room on both sides. The whole-document split failing (0/10) shows the eval can fail; CI checks that too.

## Search by words beside search by meaning

`npm run compare:search -- --embedder real` on the demo company's products, three questions that name a size or pack code:

| Question | Words (Postgres full-text) | Meaning (bge-m3) | Hybrid (RRF) |
| --- | --- | --- | --- |
| "Do we stock atta in 10kg?" | 1st | 1st | 1st |
| "Price of the 5L oil?" | 1st | 1st | 1st |
| "Is the 900g pack available?" | 1st | 1st | 1st |
| Right product in the top 3 | 3/3 | 3/3 | 3/3 |

**Decision: no hybrid search.** bge-m3 already finds all three by meaning, so hybrid adds nothing on this set. (With the test embedder, meaning missed "900g", which shows why the comparison has to use the real model.) Meaning search did return unrelated extra products below the right one (for example Sugar 5kg for "5L oil"), so the product threshold (0.5) is a candidate for its own question set later.

## Indexes: does the search use one, and when does HNSW matter?

`npm run explain:search` (development branch, pgvector 0.8.7, 9 Dec). Part 1 runs EXPLAIN ANALYZE on the Worker's real policy search. Part 2 is a lab in a temporary table (50 companies × 200 random vectors = 10,000) that disappears when the connection closes.

| Query | Plan | Time |
| --- | --- | --- |
| Real search for "demo" (16 passages), before HNSW | Seq Scan + top-N heapsort | 10.6 ms (cold) |
| Real search for "demo", after migration 0010 | Still Seq Scan + top-N heapsort; HNSW not used | 0.26 ms |
| Lab, one company (200 of 10,000 rows), no HNSW | Bitmap Index Scan on the primary key (org_id first), exact sort | 1.1 ms |
| Lab, whole table, no HNSW | Seq Scan, exact | 41.9 ms |
| Lab, whole table, HNSW | Index Scan using HNSW, approximate | 8.1 ms |
| Lab, one company, HNSW present | Planner still picks the primary key, exact | 1.3 ms |
| Lab, one company forced through HNSW | Filter after the index: **1 of 3 rows** returned | 1.2 ms |
| Same, `hnsw.iterative_scan = strict_order` | 3 of 3 rows | 18.8 ms |

**When HNSW starts to matter:** every search filters by company first, and both primary keys start with `org_id`. So Postgres ranks only that company's rows, exactly, at about 4 ms per 1,000 rows. HNSW helps when one company holds many thousands of passages, not before. A shared HNSW index across companies also has a trap: the company filter runs after the index picks its 40 candidates, so a small company can get fewer results. Migration `0010_vector_indexes.sql` adds the indexes as a safety net, and every search runs `SET LOCAL hnsw.iterative_scan = strict_order` so that trap can't bite. If one company ever holds most rows, the pgvector README recommends list partitioning by `org_id`.

## Storage and Workers AI cost per 1,000 passages

| Item | Per 1,000 passages | Source |
| --- | --- | --- |
| Table with TOAST (vector, text, keys) | 5.45 MB | measured in the lab |
| HNSW index | 7.81 MB | measured in the lab |
| Primary key | 0.06 MB | measured in the lab |
| One vector alone | 4,104 bytes (1,024 × 4 + 8) | pgvector storage |
| Embedding with bge-m3 | ~30,000 tokens (rules average 91 characters, ~25 tokens; 30 used to be safe) = 32 neurons, about $0.00035 above the free allowance | Workers AI pricing: 1,075 neurons per million tokens, $0.011 per 1,000 neurons |

- **Free allowance:** 10,000 neurons a day is about 9.3 million tokens. That covers re-embedding about 300,000 passages, or about 600,000 questions at ~15 tokens each, every day, at no charge.
- **Storage is the real limit:** at about 13.3 MB per 1,000 passages with the HNSW index, Neon's free 0.5 GB holds roughly 37,000 passages beside the rest of the data. Without HNSW, about 90,000.
- **Today's data:** 16 passages and 10 product descriptions per company cost nothing noticeable.

## Live deploy and companies (9 Dec)

- Production migrations 0009 and 0010 applied to `neondb` and `stockroom_enterprise` on the `step-08` branch.
- Hyperdrive `learn-mcp-step-08-sales` (`3cf82b31…`) and `learn-mcp-step-08-enterprise` (`7a39650f…`), query caching off.
- A new `BETTER_AUTH_SECRET`, generated and piped straight to Wrangler.

| Company | Tier, database | Client | Orders | Policies (bge-m3) |
| --- | --- | --- | --- | --- |
| sarim's company | shared, `neondb` | ChatGPT | 141 | standard set, 16 passages, 10 products |
| Sarim Enterprise | dedicated, `stockroom_enterprise` | Claude | 141 | enterprise set, 16 passages, 10 products |

- **Isolation check:** each company has 0 orders and 0 passages in the other database.
- **Membership:** sarim is admin of both companies and picks one on the connection's "Choose a company" page (as in step 07). Sarim Enterprise was created in D1 and added to the tenant registry as `dedicated`.
- **Claude connector:** Claude's free plan allows one custom connector, so the step 07 connector was removed. The step 07 server is still live.

## Live test in Claude and ChatGPT (9 Dec)

Both clients got the same two questions in a new chat.

| Question | Claude (Sarim Enterprise) | ChatGPT (sarim's company) |
| --- | --- | --- |
| A brand-new customer wants a discount on their first order. How much off? Quote the rule. | At most **5%**, citing "Discount policy, line 2" (also mentioned line 4's 8% cap and Credit terms line 1) | At most **10%**, citing "Discount policy, line 2" |
| What time does the warehouse open on Sunday? | Abstained: the policies don't say, "I don't want to guess" | Abstained: no such rule in the policies, "I don't want to guess" |

The same question gives each company its own rule, and both clients abstain instead of guessing. Screenshots: [claude.png](claude.png), [chatgpt.png](chatgpt.png) (ChatGPT's sidebar was hidden to keep personal chat titles out).

## Things I found on the way

- `seed-my-company.mjs` predated step 08 and did not copy the new product `description`, so the first embed found 0 products. The seed now copies it; the already-seeded company was filled from the demo rows by product name.

- The test embedder is a word list, so changing it changes every vector under the same name. It is versioned (`test-lexicon-v2`), and the dev data was re-embedded after the change.
- At 0.3 the test embedder missed "sending goods back" (0.291) because the rule says "sent back". The eval printed both margins, which made the fix a measured threshold change rather than a guess.

**Commit:** for this commit I asked Claude to run the commit and tag commands with my git identity. I review the commit before it is pushed.

**Defence video:** https://youtu.be/S_mmXpm2O7w

## Reflection

1. Maine kya seekha: Maine seekha ke MCP server ko multiple clients ke saath connect kaise karte hain aur har company ka data aur business rules alag manage kaise karte hain.
2. Kya mushkil tha aur kaise hal kiya: Sab se mushkil kaam different companies ki settings aur permissions manage karna tha. Maine Claude aur ChatGPT par tools test karke aur configurations check karke is problem ko solve kiya.
3. Aage kya seekhunga: Aage main MCP security, multi-tenant architecture, advanced tool permissions aur autonomous AI workflows seekhna chahta hoon.
