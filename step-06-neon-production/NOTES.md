# Step 06: Production data tools on Neon, my notes

**Live MCP URL:** https://learn-mcp-step-06.mrsarimofficial.workers.dev/mcp

The step 05 server (copied as `learn-mcp-step-06`, with its own D1 sign-in database `learn-mcp-step-06-auth`) becomes production-shaped: it reaches Neon only through Hyperdrive, staff can page through orders and record new ones, and every business table has row-level security forced on, so one company never sees another's rows even if a query has a bug.

## Neon setup

| Piece | Value |
| --- | --- |
| Branches | `step-06` (from `step-05`) is production, used by the live Worker; `step-06-dev` (from `step-06`) is for `npm run dev` and the tests. Neither auto-deletes |
| Owner address | `.env.migrate.deploy` (production) and `.env.migrate` (dev), both git-ignored, `sslmode=verify-full`. Only the migration and setup scripts use them |
| The Worker runs as | `stockroom_app`, through Hyperdrive. The Worker has no connection string of its own |
| Local dev | `npm run dev` loads `.env.dev` (git-ignored), which points the `HYPERDRIVE` binding at `step-06-dev` as `stockroom_app` |

## Roles (`db/migrations/0006_app_roles.sql`)

- `stockroom_app` is created **in SQL** (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`, no password in the migration). Roles made in the Neon console join `neon_superuser`, which brings `BYPASSRLS`.
- It belongs to `stockroom_reader` (`SELECT` on the five tables and the flat sheet) and the new `stockroom_writer`, which may only `INSERT` into `orders` and `order_items`. That is all `create_order` needs: no `UPDATE`, no `DELETE`.
- `TRUNCATE` is revoked on all ten business tables from everyone, the owner included, because row-level security does not apply to `TRUNCATE`.
- `scripts/app-role-lib.mjs` sets a fresh random password and first checks the role really has no superuser, `BYPASSRLS`, `CREATEDB`, `CREATEROLE` or `neon_superuser` membership. The password goes straight into `.env.dev` or Hyperdrive and is never printed.
- `neondb_owner` **does** have `BYPASSRLS` (through `neon_superuser`). I saw what that means while checking Claude's answers: as the owner, setting the company changed nothing and I got every company's rows, three times Claude's totals. That is exactly why the Worker must never connect as the owner.

## Hyperdrive (`scripts/hyperdrive.mjs`, `npm run db:hyperdrive`)

- Config `learn-mcp-step-06-sales`, ID `e83bc06a9d144b108e6fe7f7ceaf9503`, bound as `HYPERDRIVE` in `wrangler.jsonc`. The Worker uses `env.HYPERDRIVE.connectionString`.
- The script resets `stockroom_app`'s password on `step-06`, builds the **direct** (not pooled) address, and runs `wrangler hyperdrive create` (or `update` once the ID is in `wrangler.jsonc`) with node and no shell, so the password is never typed, shown or logged.
- **Query caching is off.** A cache keyed on the SQL text and parameters cannot see `app.tenant_id`, so it could hand one company's cached answer to another.
- **What pooling changes:** Hyperdrive keeps warm connections near Neon, so each request opens a cheap client and skips the slow TLS and login setup to Neon. In transaction mode a connection is shared between requests, so any `SET` would leak to the next request; that is why the company is set **per transaction** with `set_config(..., true)`, which ends with the transaction.

## One way in: `forTenant` (`src/tenant.ts`)

Every tool reaches Neon through one helper: connect, `BEGIN` (`READ ONLY` for read tools), `SELECT set_config('app.tenant_id', $1, true)` with the company from the verified token, run the work, `COMMIT`, `ROLLBACK` on any error, always close. Tools never open a client or set the company themselves, and no tool takes a company as input. The queries still filter on `org_id = $1` as well: defence in depth, and what the query check below relies on.

## Row-level security (`db/migrations/0007_row_level_security.sql`)

`ENABLE` and `FORCE ROW LEVEL SECURITY` on all ten tables with `org_id` (the five sales tables, `staging.flat_sales` and the 1NF and 2NF staging tables), each with one policy `company_rows` for all roles: `USING` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`. With no company set the setting is NULL, so nothing matches: it fails closed. The owner's scripts (`seed-my-company.mjs`, the test setup) set the company the same way before writing.

The gaps from lesson 19.10, closed: "not found" errors read the same whether a customer or product doesn't exist or belongs to another company; no `SECURITY DEFINER` function, no view that isn't `security_invoker`, no materialized view; `TRUNCATE` revoked; Hyperdrive caching off; `databaseError` logs only the Postgres error code and constraint, never `detail`, which can contain row values.

## The tools (7)

| Tool | What it does |
| --- | --- |
| `list_orders` (new) | Newest first, 1 to 50 per page (default 20), filters by date range, part of a customer's name, part of a product's name. A keyset cursor on `(order_date, order_id)`, sent as opaque base64url and checked with Zod; a bad cursor gets a recoverable error. `%` and `_` in a filter are matched literally |
| `get_sales_summary` (new) | Totals grouped by `month`, `product` or `customer`, with a date range and a limit |
| `create_order` (new, writes) | Customer email, optional date (not in the future, default today in Pakistan time), 1 to 20 lines of product and quantity (1 to 1000), no duplicate products. One transaction: find the customer and products, take the next `SO-` number under a per-company advisory lock, insert the order and lines with the product's list price. Any error rolls everything back. Annotations: not read-only, not destructive, not idempotent |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members` | From earlier steps, now through `forTenant` |

## Tests on a real database: the data matrix and the query check

`npm test` creates a database per run on `step-06-dev`, runs every migration, and adds two more companies: one with an unmistakable "secret" sale, one with a customer and two products for the write tests. The tests run as `stockroom_app` through `forTenant`.

- **Data matrix** (`test/data-matrix.test.ts`, lesson 19.12): as company A, for every table `stockroom_app` can read, A sees all of its own rows and none of B's; inserting a row for B is refused; no tool answer contains B's names.
- **Query check:** every fixed query (23 of them, plus `describe_schema`) runs once as the owner with a manual `org_id` filter and once through row-level security in the same transaction; the answers must be equal. A query that forgets `org_id` returns more as the owner, so it fails.
- **Lesson 19.10 checks:** no `SECURITY DEFINER` function, no unsafe view or materialized view, all ten tables forced with exactly one policy each, no `TRUNCATE` for anyone.

Each planted bug is added to the per-run database, checked and removed again:

| Planted bug | Data matrix | Query check |
| --- | --- | --- |
| Policy changed to `WITH CHECK (true)` | **Caught**: the insert for company B is accepted | – |
| A query run outside `forTenant` (no company set) | **Caught**: A sees 0 of its own 141 rows | – |
| A tool query without `org_id` in its `WHERE` | Passes: row-level security still hides B | **Caught**: the owner's answer differs from the RLS answer |

The third row is why both checks exist: row-level security hides a missing filter, so only a check that bypasses it can see the filter is gone.

## Evidence (7 Dec 2026)

| Check | Result |
| --- | --- |
| `tsc` | Passed |
| `npm test` | **51 of 51 passed** (41 in `server.test.ts`, 10 in `data-matrix.test.ts`) against a per-run Neon database: paging through all 141 orders exactly once, newest first (50, 50, 41), revenue 5,088,230; the cursor appears in the text as well as `structuredContent`; filters; a bad cursor; summaries; `create_order` makes SO-1000 for 801.00 then SO-1001, refuses an unknown customer or product with the same "not found in your company" text, and refuses bad input with "Nothing was saved."; the role checks (no `BYPASSRLS`, not superuser, not in `neon_superuser`, `UPDATE`, `DELETE`, `TRUNCATE` and inserting products denied); the data matrix, query check and all three planted bugs; plus the earlier steps' tests |
| Deploy | Migrations 0006 and 0007 applied to `step-06`; Hyperdrive config created; `BETTER_AUTH_SECRET` set as a secret; first live version `3e79f2bb-5360-456f-87a4-566119469d22` |
| Hyperdrive is really used | On `step-06`, `pg_stat_activity` shows 5 connections as `stockroom_app` with `application_name` **Cloudflare Hyperdrive**. `wrangler hyperdrive get`: caching disabled, `sslmode` require |
| Role and RLS on production | `stockroom_app`: `rolbypassrls` false, `rolsuper` false, not in `neon_superuser`; 10 of 10 tables have RLS enabled and forced |
| Live end-to-end script | Against the live URL with a throwaway company: 401 with discovery, sign-up, company picker, consent, token (audience `/mcp`, claim `org_id`), 7 tools, 141 orders in 3 pages, summary 141 orders and 5,088,230, an empty order refused, SO-1142 created for PKR 9,100 (142 orders), an unknown customer refused. Afterwards its 726 Neon rows and its D1 user, company and client were deleted |
| Claude | Free plan allows one custom connector, so `learn-mcp-step-05` was removed and `learn-mcp-step-06` added (OAuth, Claude's CIMD client). I made my account and company "sarim's company" on Step 06's own sign-in, and `seed-my-company.mjs` copied the demo sales into it on `step-06` (141 orders). In one chat (Sonnet 5.5): (1) November 2026 orders, 10 per page: page 1 SO-1140 to SO-1131, then, after the cursor fix below, page 2 with the cursor: SO-1130, last page, 11 orders; (2) top 3 products for 2026: Sella Rice 10kg 1,189,500, Cooking Oil 5L 971,500, Basmati Rice 5kg 884,000, total 4,747,500 across 129 orders, all equal to what I got from Neon directly; (3) a new order for Karachi Foods, 2 × Basmati Rice 5kg and 1 × Sella Rice 10kg: **SO-1142**, PKR 9,100, checked in Neon (`claude.png`). Claude guessed SO-1141 was a December order; in fact it is a March order, and numbers follow the highest number, not the latest date |
| ChatGPT | Added under **Plugins → Add custom MCP server** with OAuth; it registered by CIMD (`https://chatgpt.com/oauth/client.json`). In one chat: (1) the same two pages of November orders, using the exact `nextCursor` from page 1, 11 orders worth 439,200; (2) top 3 products for 2026 now including Claude's order: Sella Rice 1,193,400, Cooking Oil 971,500, Basmati Rice 889,200, total 4,756,600 across 130 orders; (3) before writing, ChatGPT showed a confirmation card; once confirmed it created **SO-1143** for Lahore Traders, 3 × Cooking Oil 5L and 5 × Dates 1kg, PKR 13,350, checked in Neon: exactly one new order, 143 in my company (`chatgpt.png`) |
| Isolation on production | `step-06` holds three companies' orders: `demo` 141, mine 143, and 141 for my Step 05 company, copied when `step-06` was branched from `step-05`. That company has no account in Step 06's sign-in database, and neither Claude nor ChatGPT ever showed its rows |

Claude typed the prompts for me in the app's browser pane. I approved each tool use and the ChatGPT order confirmation myself, and both screenshots are captures of those real chats.

## Bugs I found on the way

- **Claude could not fetch page 2.** `list_orders` put `nextCursor` only in `structuredContent`; the text said "pass nextCursor" without the value. Claude.ai showed the model the text, so Claude (rightly) refused to invent a cursor. The tests read `structuredContent` directly, so they missed it. The cursor is now in the text too, with a test, and I redeployed (version `aef40361-df48-4956-9c20-e7c2e9e9a03c`). Lesson: test what the model actually sees, not only the structured result.
- **The Allow page undersold the access.** It still said "It cannot change or delete anything", true in step 05 but not with `create_order`. It now says the app may read sales data and the member list "and record new orders for your company. It cannot change or delete existing data." Redeployed as `65e503eb-874a-45b7-802c-dcdc4280862f`. My Claude consent, and probably ChatGPT's, were given on the old wording; the access granted is the same.
- **`ALTER ROLE ... NOSUPERUSER` was refused** ("permission denied to alter role"): only a superuser may repeat those attributes. The script now only sets `LOGIN PASSWORD` and checks the role's rights afterwards.
- **`compatibility_date` 2026-12-07 was rejected** by the pinned Workers runtime (workerd 1.20261129.1 stops at 2026-12-06), so the step uses 2026-12-06, explained in `wrangler.jsonc`.
- **The tests need a Hyperdrive address before they start.** `vitest.config.ts` gives the binding a placeholder that points nowhere; the test setup then picked up that placeholder instead of `.env.dev` ("proxy request failed"), so it now reads `.env.dev` only.
- **The data matrix hit "permission denied for table sales_1nf".** `stockroom_app` cannot read the 1NF and 2NF staging tables by design, so the matrix skips tables the role cannot read (their RLS is still checked by the forced-policy test).
- **Hyperdrive refused `sslmode=verify-full`** without an uploaded CA certificate, so the config uses `require`. The owner scripts keep `verify-full`.

**Commit:** for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

## Reflection

- **What I learned:** I learned how to build and test a multi-tenant sales system using Neon, PostgreSQL, MCP tools, and Cloudflare Hyperdrive. I also understood how Row-Level Security protects company data and prevents unauthorized access.
- **What was hard, and how I got past it:** The challenging part was debugging database queries, tenant isolation, and cursor-based pagination. I overcame these issues by testing carefully in Claude and ChatGPT, checking the actual database results, and fixing the bugs.
- **What I'll learn next on my own:** I want to learn more about production-level database security, advanced MCP integrations, automated testing, and building reliable AI-powered business applications.

