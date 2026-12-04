# Step 05: Relational databases and normal forms with Neon, my notes

**Live MCP URL:** https://learn-mcp-step-05.mrsarimofficial.workers.dev/mcp

The step 04 server (copied as `learn-mcp-step-05`, with its own D1 auth database `learn-mcp-step-05-auth`) gets a business database: Neon Postgres. Sign-in stays in D1. The sales data starts as a messy spreadsheet and is normalized to third normal form by numbered migrations.

## Neon setup

| Piece | Value |
| --- | --- |
| Neon project | FDE Hackathon (AWS US East 2), PostgreSQL 18 |
| Branches | `step-05` (from `production`) for this step, `step-05-dev` (from `step-05`) to experiment on. Neither auto-deletes |
| Migrations run as | `neondb_owner`, direct address, from `.env.migrate` (git-ignored) |
| The Worker runs as | `stockroom_app`, pooled address, `DATABASE_URL` in `.dev.vars` (git-ignored) and a Worker secret |
| Driver | `pg` 8.23.1 (node-postgres): Neon's recommended driver with Hyperdrive, which step 06 adds |

- **One connection per piece of work** (`src/db.ts`): a Worker may not keep a connection between requests. Each `Client` gets an `error` listener, so a dropped connection is logged instead of crashing the request, and is always closed.
- **Least privilege:** `stockroom_app` is a member of `stockroom_reader`, which may only `SELECT` the five sales tables and the flat sheet. It was made with SQL by `npm run db:app-role` (random password, written straight to `.dev.vars`, never shown), because roles made in the Neon console join `neon_superuser`.
- **`sslmode=verify-full`:** pg 8 already treats `require` as a full certificate check, but warns that pg 9 will not, so the setting says it explicitly.

## Migrations (`db/migrations/`, `npm run db:migrate`)

`scripts/migrate.mjs` applies each file once, in order, each in its own transaction, records it with a checksum in `public.schema_migrations`, refuses to continue if an applied file was edited, and takes an advisory lock so two runs cannot overlap.

| File | What it does |
| --- | --- |
| `0001_staging_flat_sales.sql` | The spreadsheet as it arrived: `staging.flat_sales`, 276 rows, 141 orders, Dec 2025 to Nov 2026 |
| `0002_first_normal_form.sql` | 1NF: `staging.sales_1nf` |
| `0003_second_normal_form.sql` | 2NF: `staging.orders_2nf`, `staging.products_2nf`, `staging.order_lines_2nf` |
| `0004_third_normal_form.sql` | 3NF, the design the server uses: `categories`, `customers`, `products`, `orders`, `order_items` |
| `0005_reader_role.sql` | `stockroom_reader`: read-only access for the Worker |

## Tables, rows and keys, using this schema

- **Table:** one kind of thing. `customers` holds customers, `orders` holds orders.
- **Row:** one of those things. Karachi Foods is one row of `customers`.
- **Primary key:** the columns that name exactly one row. In `orders` it is `(org_id, order_id)`: company plus order number inside it. In `order_items` it is `(org_id, order_id, product_id)`, a **composite key**, because one line is "this product in this order".
- **Foreign key:** a column that points to a row in another table. `orders (org_id, customer_id)` points to `customers`, so an order cannot name a customer that does not exist.
- **One-to-many:** one customer has many orders; one category has many products.
- **Many-to-many:** an order has many products and a product is in many orders. `order_items` sits between them and carries what belongs to the pair: quantity and the sale price.
- **The company in every key** (book lesson 19.7): every primary key starts with `org_id` and every foreign key includes it, so a row can only ever point at a row of the same company.

## The flat spreadsheet and its anomalies

`staging.flat_sales` repeats the customer's name, email and city and the product's name, category and price on every row. The mistakes in it are planted on purpose and are the kind real sheets have:

- Karachi Foods moved to Hyderabad on 1 Aug 2026, but only some later rows were retyped: **31 rows say Karachi, 9 say Hyderabad**.
- Black Tea 900g is "Beverages" on 24 rows and **"Drinks" on 7**.
- Four orders were typed into one row each, with lists in a cell: SO-1017 holds `Red Chilli Powder 500g; Cooking Oil 5L; Sella Rice 10kg` with quantities `7; 10; 13`.
- Quetta Dry Fruits ordered once (SO-1141), and that order is the only sale of Dates 1kg.

I predicted 281 rows; it is 276. 281 is the number of order lines, but SO-1017 and SO-1101 squeeze 3 lines into 1 row (−4), SO-1058 and SO-1133 squeeze 2 into 1 (−2), and Quetta adds 1. So in this sheet, counting rows does not count sales: that is already a 1NF problem.

Shown with queries on `step-05-dev`, each inside a transaction that was rolled back:

| Anomaly | What I did | What happened |
| --- | --- | --- |
| **Update** | Fixed Karachi Foods' city on one row | Still two cities: 30 Karachi, 10 Hyderabad. A fact stored on 40 rows must be changed on 40 rows |
| **Insert** | Added a new product, Brown Rice 5kg, that nobody has bought yet | Refused: `null value in column "order_no" ... violates not-null constraint`. A product cannot exist without a sale |
| **Delete** | Deleted SO-1141 | 0 rows left for Quetta Dry Fruits and 0 for Dates 1kg: one delete erased a customer and a product |

## Normalizing, one form at a time

### First normal form (1NF)
- **Rule:** every cell holds one value, there are no repeating groups, and each row has a key.
- **What breaks it:** `product_name`, `category`, `quantity` and `unit_price` on 4 rows hold lists such as `"6; 9"`. You cannot sum `"6; 9"`, so quantity and price had to be text.
- **Fix (0002):** `unnest()` splits the four lists side by side, one row per product; numbers become `integer` and `numeric(10,2)`; the key is `(org_id, order_no, product_name)`. If the lists in a row had different lengths, a `NULL` would appear, `NOT NULL` would refuse it and the whole migration would roll back.
- **Result:** 282 rows in `staging.sales_1nf`: the 281 lines plus Quetta's line.

### Second normal form (2NF)
- **Rule:** with a key of several columns, every other column depends on the whole key, not part of it.
- **What breaks it:** in `sales_1nf` (key: company, order, product), `order_date` and the three customer columns depend on the order alone, and `category` depends on the product alone. Only `quantity` and `unit_price` need both.
- **Fix (0003):** order facts go to `orders_2nf`, product facts to `products_2nf`, and the pair's facts stay in `order_lines_2nf`. If two lines of one order had disagreed on the date, `DISTINCT` would give two rows for one key and the primary key would stop the migration rather than guess.
- **Cleaning decision:** a product has one category, so Black Tea keeps the one used on the most lines, "Beverages" (24 against 7). The rule is written in the migration.

### Third normal form (3NF)
- **Rule:** no column depends on a column that is not the key; each fact is stored once, in the table it describes.
- **What breaks it:** in `orders_2nf`, `order_no → customer_email → customer_name, customer_city`. The city is a fact about the customer, reached through the order, so every order repeats it, which is exactly how Karachi Foods got two cities. In `products_2nf`, the category is free text per product, so "Drinks" can creep in.
- **Fix (0004):** `customers` and `categories` get their own tables; `orders` points to a customer and `products` to a category by foreign key. Karachi Foods' city is taken from its latest order: **Hyderabad**.
- **Constraints:** `NOT NULL` everywhere; `CHECK` for quantity > 0, prices ≥ 0 (list price > 0), non-blank names and the shape of an email; `UNIQUE` for category and product names, customer emails and order numbers within a company; indexes for questions by date, by customer and by product.

### The copy kept on purpose
`order_items.unit_price` looks like it breaks 3NF, because `products.list_price` already holds a price. It is kept deliberately: it is the price **at the time of sale**. Basmati Rice sold at 2450 on 18 lines (Dec to Jun) and at 2600 on 13 lines (Jul to Nov). If lines read today's catalog price, every old invoice and last year's revenue would change. `list_price` is the latest sale price (Basmati 2600, Cooking Oil 2950).

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    products {
        text org_id PK
        int product_id PK
        text name "UNIQUE per company"
        int category_id FK
        numeric list_price "today's catalog price"
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no "UNIQUE per company"
        date order_date
        int customer_id FK
    }
    order_items {
        text org_id PK
        int order_id PK
        int product_id PK
        int quantity "CHECK > 0"
        numeric unit_price "price at time of sale (copy on purpose)"
    }
```

Every foreign key includes `org_id` too, for example `orders (org_id, customer_id) → customers (org_id, customer_id)`.

## The tools (read-only, fixed SQL)

The KV notes tools, the `note://` resources, the `summarize_notes` prompt and the `NOTES` binding from steps 02 to 04 are gone. The server now has four tools, all `readOnlyHint: true`:

| Tool | What it does |
| --- | --- |
| `describe_schema` | The five tables, what each is for, their columns, keys and checks (read from `pg_catalog`), and how many rows the caller's company has in each |
| `answer_business_question` | One of ten named questions, optional `from`/`to` dates and a `limit` for top lists: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `products_not_sold`, `sale_prices_by_product`, `customers_by_last_order` |
| `compare_designs` | The same question against `staging.flat_sales` and the 3NF tables, with the differences spelled out: `customer_cities`, `product_categories`, `revenue_by_category`, `sales_lines` |
| `list_company_members` | Kept from step 04 (D1, admin only) |

- **The model never sends SQL.** It picks a question from an enum; every query is written in `src/sales.ts`, and the values it can vary (dates, limit) are `$` parameters, never pasted into the SQL.
- **Every query is scoped to the caller's company:** `$1` is always the `org_id` from the verified token, and every join matches `org_id` too.
- **Errors:** bad dates, `from` after `to` or an unknown question come back as errors the model can fix. A database failure is logged in full but reported as "could not answer just now", so connection details never reach a chat.
- **Dates and money:** dates are returned as `YYYY-MM-DD` text (`to_char`) and amounts as numbers, so the model reads them as written.

## Tests on a real database

`npm test` needs no mock: `test/global-setup.ts` creates a database `stockroom_test_<time>` on my dev branch as the owner, runs every migration on it, adds a second company with one unmistakable sale ("Other Co Secret Customer"), runs the tests as `stockroom_app`, and drops the database at the end (it also sweeps any left by a crashed run). `pg` is CommonJS, so the test runtime pre-bundles it with Vite, keeping Node's built-in modules as imports that the Workers runtime provides.

## Evidence (4 Dec 2026, `step-05-dev`)

| Check | Result |
| --- | --- |
| Connection | `npm run db:migrate` connected as `neondb_owner` to `neondb` on PostgreSQL 18.7 |
| Migrations | 0001 to 0005 first dry-run in one rolled-back transaction, then applied: `Done: 5 migration(s) applied` |
| Row counts | flat 276, 1NF lines 282, categories 6, customers 8, products 10, orders 141, order_items 282 |
| Nothing lost | Revenue `sum(quantity × unit_price)` is 5,088,230.00 in the 1NF table and in `order_items` |
| Anomalies gone (rolled back) | Karachi Foods' city changed once → 1 city. Brown Rice added with no sale → 11 products. SO-1141 deleted → Quetta Dry Fruits and Dates 1kg still exist |
| Keys and constraints (rolled back) | An order of another company pointing at a demo customer: refused by `orders_org_id_customer_id_fkey`. Quantity 0: refused by `order_items_quantity_check`. A second "Beverages": refused by `categories_org_id_name_key` |
| App role | As `stockroom_app` (pooled): `SELECT` orders (141) and the flat sheet (276) work; `UPDATE products`, `DELETE orders`, reading `schema_migrations` or `staging.sales_1nf`, and `CREATE TABLE` are all `permission denied` |
| `tsc` | Passed, exit 0 |
| `npm test` | **31 of 31 passed** against a per-run Neon database: four tools all read-only; `describe_schema` shows the five tables, `PRIMARY KEY (org_id, order_id)`, the foreign key with `org_id` and the quantity check; `monthly_revenue` has 12 months, 141 orders, 5,088,230; a November-only filter; top-list limits; Basmati's 2450 and 2600 sale prices; Dates unsold after March; all ten questions run; bad questions, dates and limits refused; a broken database URL gives a safe error without the password; `compare_designs` finds Karachi Foods' two cities, "Drinks", the 4 unreadable list rows, 276 rows against 282 lines and the 1NF break; **isolation**: the demo company never sees the other company's customer and its revenue is unchanged, the other company sees only its own sale in every tool, a company with no sales gets empty answers; `stockroom_app` can `SELECT` but not `UPDATE`, `DELETE`, read `schema_migrations` or `CREATE TABLE`; plus the step 04 tests for members, 401s, discovery, sign-up, CSP, 404 and the CIMD fetcher. Afterwards: 0 test databases left |
| Build | `wrangler deploy --dry-run`: bundles with `pg`, 694 KiB gzipped; bindings are only `DB` (D1) and `BETTER_AUTH_URL` (no KV) |
| Fresh branch | All five migrations applied cleanly to the untouched `step-05` branch (the one the live Worker uses): flat 276, categories 6, customers 8, products 10, orders 141, order_items 282, revenue 5,088,230.00 |
| Deploy | Remote D1 auth migration applied; `stockroom_app` created on `step-05` and its `DATABASE_URL` piped into `wrangler secret put` (pooled address, never shown); a new random `BETTER_AUTH_SECRET` piped in the same way; `learn-mcp-step-05` version `aab35c66-6826-4089-8108-940656e6d79a` |
| Live `/mcp` | My OAuth client script against the live URL: 401 with discovery, DCR, sign-up, company picker, consent, token (audience `/mcp`, claim `org_id`), `tools/list` shows the four tools, `describe_schema` reads Neon as `stockroom_app`, and the script's brand-new company gets **0 rows** from `monthly_revenue`: it cannot see the demo company's sales. Its test account, company and client were then deleted from the live D1 (0 users left). Steps 01 to 03 still answer 200, step 04 answers 401 |
| Live, seeded company (4 Dec) | Claude ran the same OAuth script against the live URL with a throwaway company, then `scripts/seed-my-company.mjs` copied the demo sales into it (276 flat rows). Through `/mcp`: `describe_schema` shows 6/8/10/141/282 rows for the company; `monthly_revenue` adds up to 5,088,230; best customers in Nov 2026 are Multan Grocers (109,500), Karachi Foods (102,200, now Hyderabad), Peshawar Bazaar (98,580); top product Sella Rice 10kg (1,267,500); average order 36,086.74 over 141 orders; `compare_designs customer_cities` reports Karachi Foods with 2 cities in the flat sheet and 1 in `customers`; `from` after `to` is refused with a "Swap them" message. Afterwards the test user, company, client and all 723 seeded rows were deleted; only the `demo` company's 141 orders remain |
| Claude connector | Free plan allows one custom connector, so the Step 04 connector was removed and `learn-mcp-step-05` added (OAuth detected, Claude's CIMD client). Claude reached the Step 05 sign-in page. I created my own account there (Step 05 has its own sign-in database, so my Step 04 account did not exist) and my company "sarim's company" (admin); `seed-my-company.mjs` then copied the demo sales into it on the `step-05` branch: 141 orders, revenue 5,088,230, the same as `demo` |
| Claude | In a new chat on claude.ai (Sonnet 5.5) with the `learn-mcp-step-05` connector: (1) the schema explanation came from `describe_schema` with my company's counts 6/8/10/141/282, keys with `org_id` and the copied `unit_price`; (2) Claude called `answer_business_question` with `best_customers` (2026-11-01 to 2026-11-30, limit 3), then `top_products` and `average_order_value`: Multan Grocers 109,500, Karachi Foods (Hyderabad) 102,200, Peshawar Bazaar 98,580; Sella Rice 10kg first at 1,267,500; average order 36,087 (rounded from 36,086.74); (3) for Karachi Foods it called `compare_designs` and explained the update anomaly: 40 flat rows, the city retyped on each and only some changed to Hyderabad, now stored once in `customers` (`claude.png`). Claude typed these three prompts for me in the app's browser pane, and both `claude.png` and `chatgpt.png` are captures Claude took of those real chats |
| ChatGPT | Added under **Plugins → Add custom MCP server** with OAuth; it registered by CIMD (client ID `https://chatgpt.com/oauth/client.json`) and, since the browser was already signed in to Step 05, went straight to the Allow page. In one chat with `@learn-mcp-step-05`: (1) the schema explanation used the live counts 6/10/8/141/282, the keys with `org_id` and the copied `unit_price`; (2) November 2026 top customers Multan Grocers Rs 109,500, Karachi Foods (Hyderabad) Rs 102,200, Peshawar Bazaar Rs 98,580, top product Sella Rice 10kg Rs 1,267,500, average order Rs 36,086.74 (5,088,230 / 141); (3) Karachi Foods' two cities explained as an update anomaly across its 40 flat rows, fixed by storing the city once in `customers` (`chatgpt.png`) |

## Bugs I found on the way

- **A product never appeared.** The generator picked products with `(o*3 + l*7) % 9`; `3o` is always a multiple of 3, so Black Tea could never come up. Changed to `o*4` (4 shares no factor with 9). The migration had only run on my own uncommitted dev branch, so I undid it there and ran it again. Once a migration is committed or shared, the fix goes in a new migration instead.
- **Dates shifted by a day.** `pg` turns a Postgres `date` into a JavaScript date at local midnight, so 1 Dec 2025 printed as `2025-11-30T19:00Z`. Dates are read as plain `YYYY-MM-DD` text.
- **The sign-in pages still talked about notes.** Testing in ChatGPT, the Allow page said the app wanted to "read, save and delete" my Stockroom notes, text copied from step 04. Step 05 only reads sales data, so `src/pages.ts` now says "Stockroom sales data" and "It cannot change or delete anything". Typecheck and 31/31 tests passed, then I redeployed (version `f2b4c86f-1f64-4ec3-8557-8b21af4183ca`) and checked the three live pages; `/mcp` still answers 401 without a token.
- **A bad URL could print a password.** When `.env.migrate` held a wrong value, Node's `Invalid URL` error printed the whole value. Both scripts now check with `URL.canParse` and never echo it.

**Commit:** for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

## Reflection

- **What I learned:** I learned how the sales database is structured and how different tables are connected. I also learned how to use MCP to retrieve sales information and generate useful business insights.
- **What was hard, and how I got past it:** Understanding database relationships and SQL queries was challenging. I overcame this by exploring the database structure and testing different queries.
- **What I'll learn next on my own:** I will learn advanced SQL queries, database optimization, and how to build AI-powered analytics systems using MCP.
