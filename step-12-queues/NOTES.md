# Step 12: Background work with Queues, my notes

**Live MCP URL:** https://learn-mcp-step-12.nmovie995.workers.dev/mcp

The step 11 server, copied as `learn-mcp-step-12`, can now import a CSV of orders **in the background**. The tool `bulk_import_orders` checks the file, records an import, puts the rows on a **Cloudflare Queue** in batches of 50 and answers at once with an import ID. A **queue consumer** in the same Worker writes the orders later, and `get_import_status` shows how far it got, with a reason for every row that failed.

## What was built

| Piece | Where |
| --- | --- |
| Tool `bulk_import_orders` (admin only, annotations: not read-only, not destructive, not idempotent). Input is one string, the CSV text, at most 90,000 bytes and 1,000 rows. It checks the header (`customer_email,product,quantity` and an optional `order_date`; unknown, missing and duplicate columns are refused), makes an import ID, records the import for the caller's company, splits the rows into batches of 50 (at most 20) and sends them with `sendBatch`. It returns `{import_id, status: "queued", total_rows, batches}` immediately. If the queue refuses the messages, the import is marked `failed` and the tool says so | `src/server.ts`, `src/imports/csv.ts` |
| Tool `get_import_status` (read-only, optional `import_id`, otherwise the caller's latest). Only the caller's own imports. The answer is small even for 1,000 failures: rows created, rows failed, at most 8 groups of failures (reason code, a count, the first 10 row numbers, one example reason) and whether the import has finished | `src/imports/imports.ts` |
| Tables `imports` and `import_rows` in Neon (migration `0012_order_imports.sql`), both with `org_id`, forced row-level security on `app.tenant_id` and the same grants pattern as the other tables. `import_rows` has the primary key `(org_id, import_id, row_no)` | `db/migrations/0012_order_imports.sql` |
| Queue `learn-mcp-step-12-order-imports`, bound as producer `ORDER_IMPORTS` **and** consumed by this Worker (`max_batch_size` 5, `max_batch_timeout` 5 s, `max_retries` 3, `retry_delay` 10 s, `max_concurrency` 2), with the dead-letter queue `learn-mcp-step-12-order-imports-dlq`, which has its own consumer (batch of 10, 5 retries) | `wrangler.jsonc` |
| Every message is wrapped in the **tenant envelope** (`orgId`, `userId`, `requestId`) built from the verified token, plus the import ID, the header's column count and up to 50 rows. No tool takes a company or user as input | `src/imports/message.ts` |
| The consumer (`queue()` in `src/index.ts` calls `handleQueue`) | `src/imports/consumer.ts`, `src/imports/write-batch.ts` |

## How the consumer works (and why)

A queue delivers each message **at least once**, in batches, long after the request that sent it. So the consumer assumes: a message can arrive twice, the person who started the import may not be allowed to any more, and a body is not trusted just because our own tool wrote it.

For each message, in this order:

1. **Validate the body** with a Zod schema. A body that is not a valid message is acknowledged and dropped: the same bytes would fail the same way.
2. **Read company and person from the envelope only**, find the company's database with the same tenant router the tools use (D1 registry, then `salesDatabaseFor`; a dedicated company whose binding is missing is never sent to the shared database) and open one transaction through `forTenant`, so row-level security limits every statement to that company.
3. **Lock the import** (`SELECT ... FOR UPDATE`). It must exist for the envelope's company (another company's import ID is simply "no such import" under row-level security) and must have been started by the envelope's person. Otherwise the message is dropped and nothing is written.
4. **Authority at run time.** Right before writing, the person's **current** membership and role are read from D1. If they were removed, or are no longer an admin, the import is marked `refused` with a plain reason and nothing is written; every later message of that import finds it refused and does nothing.
5. **Check each row** (valid email, product, quantity from 1 to 1000, a real date that is not in the future) and write the good rows in a fixed number of statements: one lookup of the customers and one of the products (both filtered by `org_id`), the company's order-number lock and the next number (the same lock and query as `create_order`), then one insert each for orders, order lines (priced at the product's list price now) and the `import_rows` records. A row that fails is recorded as `failed` with a reason code and a reason, and the rest carry on. A 50-row message takes about ten statements, not about 450 (the first version called the single-order code once per row and was far too slow against Neon).
6. **Idempotent by import ID + row number.** A row's order and its `import_rows` record are written in the same transaction; `import_rows` has the primary key `(org_id, import_id, row_no)`; rows already recorded are skipped. A message delivered twice, or retried after a crash, never creates a second order.

**Retry or not (the rule):** a problem that another attempt could fix is **retried**; a problem that would repeat is **recorded or dropped, never retried**.

- Retried (with a delay of 10, 20, 40 ... seconds, at most 5 minutes): the database or D1 could not be reached, a binding is missing, and anything unexpected. After `max_retries` Cloudflare moves the message to the dead-letter queue.
- Not retried: an invalid message, an unknown import, an envelope person who did not start the import, a refused person, an invalid row, a customer or product the company does not have. These are answered once.

**The dead-letter consumer** takes a message that failed its retries, marks that message's unrecorded rows `failed` with the code `gave_up` and a reason ("this batch could not be saved after several tries ... safe to import these rows again in a new import") and advances the import, so the import **finishes** instead of waiting forever. It creates no order, so it needs no role check, but it still requires the import to belong to the envelope's company and person.

## Deploy (10 Dec 2026)

- Own resources for step 12 (nothing shared with step 11): D1 `learn-mcp-step-12-auth` (`8438ad5f…`, 2 auth migrations), KV `learn-mcp-step-12-cache` (`6a3164c3…`), Hyperdrive `learn-mcp-step-12-sales` (`f97d581a…`) and `learn-mcp-step-12-enterprise` (`0fab2da1…`) with query caching off, queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`, a Neon branch `step-12` (from `step-11`, auto-delete off, migration 0012 applied to `neondb` and to `stockroom_enterprise`) and a new `BETTER_AUTH_SECRET` (made fresh, passed to `wrangler deploy --secrets-file` from a temporary file that was deleted straight after). Version `ec8aebab`.
- `wrangler queues info` shows the order-imports queue with 1 producer and 1 consumer (this Worker) and the dead-letter queue with 1 consumer (this Worker).
- **Accounts:** I did not sign up again. I copied the rows of `user`, `account`, `organization`, `member` and `tenant` from step 11's D1 into step 12's D1 (1 user, 2 companies, 2 members, 1 tenant row). I did **not** copy sessions, OAuth tokens or JWKS keys, because they are tied to the old secret. The Neon branch is a fork of step 11, so the two companies' data (and their embeddings) were already there and I did not run the seed or the embeddings again.
- `compatibility_date` is still `2026-12-06`, not today's date: the pinned workerd (1.20261129.1) does not know later dates. There is a comment about it in `wrangler.jsonc`.

## Tests

- New file `test/imports.test.ts` with **34 tests, all passing** (run on its own, after the last change to the consumer: 34 of 34 in 506 s, because the tests write to a real Neon database). They cover:
  - the CSV check, the queue settings in `wrangler.jsonc` (batch, retries, dead-letter queue, consumer for both queues) and the retry delay;
  - the producer: the envelope is built from the token; a forged `org_id` argument is refused; a member who is not an admin is refused; a bad header or too big a file is refused; a queue failure marks the import `failed`;
  - the consumer: good rows and a bad row for **every** reason code; the same message delivered twice, concurrently and one after the other, creates each order once; a half-written first attempt is finished by the retry; the full path from tool to consumer; the dedicated tier;
  - **authority at run time:** the person is **removed** between two batches, and the remaining batch is refused, writes nothing and marks the import `refused` with the reason; the person is **demoted** to member and the same happens; an owner keeps importing; the status of a refused import says why;
  - **tenant isolation:** a message with another company's envelope writes nothing in either company; a message with another person's envelope is dropped; a CSV that names another company's customer fails the row with the same words as an unknown customer; unsafe IDs in the envelope are refused; `get_import_status` shows only the caller's own imports (another company's import, planted in the test setup, is never shown);
  - retry or not: an invalid body is acknowledged, an unreachable database is retried, a missing binding is retried, an unknown queue name retries the whole batch;
  - the dead-letter consumer: marks rows `gave_up`, finishes the import, skips rows already recorded and ignores a refused or foreign import;
  - the answer stays small with 1,000 failed rows (at most 8 groups, at most 10 row numbers each).
- The older test files were changed for the new tools and tables: `test/server.test.ts` (24 tools and the annotations of the two new ones), `test/data-matrix.test.ts` (the two new tables, the new fixed queries, the other company's planted import) and `test/tenancy/cross-tenant.test.ts` (probes for both tools).
- `npm run typecheck` is clean.
- **Whole suite (10 Dec 2026, one run, about 33 minutes): 276 of 277 tests passed, 15 of 16 files.** The one failure was `test/widgets.test.ts` ("turns each grouping into bars the chart can draw"): `get_sales_summary` got "The sales database could not answer just now" (a database error with no code, which looks like a dropped Neon connection, the same kind of failure as in step 10). I did not find out more than that. That file passed **25 of 25** when I ran it alone straight after.
- **I changed the consumer and `test/data-matrix.test.ts` while that whole run was going**, so it did not test the final code. After it I ran again: `test/imports.test.ts` **34 of 34** (final consumer), and `test/data-matrix.test.ts`, `test/server.test.ts` and `test/tenancy` together (7 files) **130 of 130**. **I did not run the whole suite again in one go**, so I cannot say "277 of 277 in one run".
- **Not tested:** the free plan's CPU limit for queue consumers (10 ms of CPU per invocation, network waits excluded) was not measured separately; the live imports below finished without a problem on this plan. The dead-letter path was tested with a hand-made batch (`createMessageBatch`) and not by making a real message fail three times on the live queue. A removal mid-import was tested in the test suite, **not live**.

## Live test (10 Dec 2026)

I used `sample-orders.csv` (13 rows: rows 2 to 9 are good, row 9 has a blank date, rows 10 to 14 are bad: an unknown customer, an unknown product, a quantity "lots", a date in the future, and "not-an-email"). The expected result was **8 created and 5 failed**.

### Claude (claude.ai, free plan, Sonnet 5.5), connector `learn-mcp-step-12`, sarim's company (shared database)

I removed the step 11 connector (the free plan holds one custom connector) and added `https://learn-mcp-step-12.nmovie995.workers.dev/mcp`. Claude's own OAuth client was detected, I signed in, chose sarim's company and pressed Allow. Claude asked me to approve `get_import_status` once.

Prompt (the CSV was pasted under it, as written in `sample-orders.csv`):

```text
Use the bulk_import_orders tool to import this CSV exactly as written (pass it unchanged as the csv argument). Then call get_import_status with the import_id it returns, and keep checking until the import is finished. Show me the import id, how many rows were created and failed, and the reason for each failed row.
```

Claude answered: import `348724c4-5972-407f-90e2-9af4557d9106`, finished, **8 of 13 created, 5 failed**, and listed rows 10 to 14 with the right reasons (no customer with that email; no product named Golden Saffron 1g; quantity "lots" is not a whole number from 1 to 1000; the date 2027-01-15 is in the future; "not-an-email" is not a valid email address). It also said that row 9, with a blank date, was imported with today's date. **Proof in Neon:** the `imports` row is `finished` (13 rows, 1 batch, about 6 seconds from start to finish), `import_rows` has rows 2 to 9 as `created` (orders SO-1144 to SO-1151) and rows 10 to 14 as `failed` with the codes `unknown_customer`, `unknown_product`, `bad_quantity`, `future_date` and `bad_email`.

One thing Claude said is only half right: "the import isn't idempotent and would duplicate the 8 that succeeded". Sending the **same file again** is a **new import** with a new ID, so yes, it would make the orders again. What is idempotent is **one import's messages**: the same message delivered twice never makes a second order.

### ChatGPT (Plugins, custom MCP server), plugin `learn-mcp-step-12`, Sarim Enterprise (dedicated database)

I added the plugin with OAuth, signed in with the same account (the session was still open), chose **Sarim Enterprise** and mentioned `@learn-mcp-step-12` in a new chat with the same prompt and CSV. ChatGPT asked me to approve the tool once. It answered: import `19b6c338-e57c-4678-89ce-5bcad7abeeeb`, finished, 8 created, 5 failed, rows 10 to 14 with their reasons. **Proof in the dedicated database `stockroom_enterprise`:** the import belongs to Sarim Enterprise's `org_id`, 8 rows `created` (orders SO-1142 to SO-1149 in that company's own numbering) and 5 `failed` with the same five codes. That database holds imports of **one** company only, and Claude's import (sarim's company, shared database) is not in it.

### Screenshots

- `claude.png`: the Claude chat: my prompt, the import ID, "Rows created: 8 of 13", "Rows failed: 5" and the reason for each failed row. A capture of the real chat in the browser pane, with nothing edited (converted from JPEG to PNG).
- `chatgpt.png`: the ChatGPT chat: the prompt, the import ID, 8 created, 5 failed, "Final status: Finished" and the failed rows with their reasons. Same kind of capture.

I did not use the "wait for it to finish" step of the prompt as a test of timing: both imports had finished by the time the model called `get_import_status`, so neither screenshot shows a `running` state.

## How `bulk_import_orders` would change with the MCP File Uploads extension

Today the CSV travels **inside the tool call** as one string. That is why the tool has a cap (90,000 bytes, 1,000 rows): the model has to read the file and copy every byte into the argument, and the whole file passes through the model's context.

The **File Uploads extension** (`io.modelcontextprotocol/files`, for protocol revision 2026-07-28 and later) is built for this. I read its description in the MCP docs; **I did not build or test any of this, and I did not check which clients support it yet.** The working group's own page lists the declarative file input as a **draft** proposal, so the details may change. As I understand it:

1. The tool would declare the argument as a file in its input schema (`x-mcp-file` with `accept: ["text/csv"]` and a `maxSize`), instead of a `csv` string. The **client** fills it in (id, name, mime type, size, and an optional SHA-256 digest), so the model never has to copy the bytes. A client that does not support the extension ignores the marker, so I would keep the current text-based tool as the fallback, or offer a variant that takes a link to a file already uploaded.
2. The server answers the first call with an `upload_required` result: an upload URL, headers, an expiry and a `requestState`. For Cloudflare that is a **pre-signed R2 URL** for an object under the company's prefix, for example `org:<orgId>:imports/<importId>.csv`, built with the tenant helper from the verified token (never from anything the model sends), so one company can never write into another company's folder.
3. The client uploads the file straight to R2 with a `PUT` (the bytes travel outside JSON-RPC) and calls the tool again with the same arguments and the `requestState` unchanged. The `requestState` must be sealed and bound to the company, the person and the import, like the confirmations in step 16.
4. The tool then **checks that the object really arrived** (size, and the digest if I asked for one), records the import and sends **one small queue message** with the envelope and the R2 key (and a byte range), not the rows themselves. The consumer would read the file from R2 in slices and write each slice with the same code as today. The 128 KB message limit and the 1,000-row cap would stop being a problem, and a million-row file becomes possible.
5. What stays the same: the tenant envelope, the re-check of the person's membership and role right before each write, the `(import_id, row_no)` idempotency, the dead-letter queue and `get_import_status`. What is new to defend: the upload URL is a credential (short expiry, one object, one method), an R2 object that was never imported needs a lifecycle rule to delete it, and the file's content is still untrusted data, so row checks stay.

## Leftovers and things I did not do

- The first deploys of step 11 left unused resources in my old Cloudflare account; I have not deleted them (my decision, unchanged).
- `.env.migrate.deploy` now points at the step-12 Neon branch; the step 11 one is kept in `.env.migrate.deploy.step11.bak` (git-ignored).
- Step 10's defence video and tag `step-10-done` are still open.

## Reflection

1. **What I learned:** Maine seekha ke CSV ke through ek saath multiple orders import kar sakte hain.
2. **What was hard and how I got past it:** Mushkil failed rows ko identify karna tha, lekin import status check karke errors aur unki reasons samajh aa gayin.
3. **What I will learn next on my own:** Aage main bulk data validation, error handling aur automated imports ko aur deeply seekhna chahta hoon.
