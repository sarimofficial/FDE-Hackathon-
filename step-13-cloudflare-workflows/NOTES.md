# Step 13: Durable jobs with Cloudflare Workflows, my notes

**Live MCP URL:** https://learn-mcp-step-13.nmovie995.workers.dev/mcp

The step 12 server, copied as `learn-mcp-step-13`, can now build a **year-end sales report as a Cloudflare Workflow**. `start_sales_report` starts the run and answers at once with a report ID. The Workflow reads the year's orders from Neon page by page, adds them up by month, product and customer, saves a **draft** report, then **waits for an admin to approve** it (`step.waitForEvent`). Only after that, and after a last check of who is allowed, does it publish. `get_report_status` shows how far it got, and `approve_report` (admin only) sends the approval.

## What was built

| Piece | Where |
| --- | --- |
| Tool `start_sales_report` (adds data, not read-only, not destructive). Input: the year (default the current one). It records a report row for the caller's company, starts one Workflow instance whose ID **is** the report ID, and returns `{report_id, status: "queued"}`. At most 5 reports can be active in a company; a start that fails marks the report `failed` instead of leaving it waiting | `src/server.ts`, `src/reports/store.ts` |
| Tool `get_report_status` (read-only, optional `report_id`, otherwise the caller's latest). Returns the stage, how many pages and orders were read, the draft summary (totals, best month, top products and customers) and, if the run stopped, a plain reason. Only the caller's own company's reports | `src/server.ts`, `src/reports/store.ts` |
| Tool `approve_report` (admin only). Sends the event `report-approval` to the Workflow instance, carrying the approver | `src/server.ts` |
| Workflow `GenerateSalesReport` (`learn-mcp-step-13-sales-report`, bound as `SALES_REPORT`). Steps: `begin`, `read-page-N` (250 orders a page), `build-report`, `save-report`, `wait-for-approval` (3 days), `publish` | `src/reports/workflow.ts` |
| Table `sales_reports` in Neon (migration `0013_sales_reports.sql`) with `org_id`, forced row-level security on `app.tenant_id`, CHECKs on the status values, and the same grants pattern as the other tables | `db/migrations/0013_sales_reports.sql` |

## How the Workflow works (and why)

- **The tenant envelope is the Workflow's params** (`orgId`, `userId`, `requestId`, year, report ID), built from the verified token. No tool takes a company or person as input.
- **Every step's queries go through the tenant router** (the same D1 registry and `salesDatabaseFor` the tools use, then `forTenant`), so row-level security limits each step to that company. A company on the dedicated tier is read from its own database.
- **The business state lives in Neon, not in the engine.** The row in `sales_reports` is the truth; the Workflow engine only runs the steps. The report ID is the Workflow instance ID.
- **A foreign ID never reaches the engine.** `get_report_status` and `approve_report` look the report up in Neon first (under the caller's company). Another company's ID is just "no such report". The engine's own error text is never given to the model, only its status word.
- **Each step is safe to run twice.** A page is read with keyset paging on the order ID (the next 250 orders after the last one), the tallies are merged by a pure function, and every UPDATE names the states it may start from and sets the same values, so a retried step gives the same result.
- **Retry or not.** A step that touches the database retries up to 4 times with a 10 s delay (exponential), and each step has a 1 minute timeout. A problem that would repeat (a wrong company, a person who did not start the run, a refused approver) throws `NonRetryableError` and is **not** retried. If the 3 days pass with no approval, the report is marked `expired`.
- **Authority at run time.** Right before `publish`, the Workflow re-reads from the database that the **approver is still an admin** and that the **starter is still a member**. If not, the run ends `refused` with a plain reason and nothing is published. The approval event was already accepted; it is the final check that decides.

## Deploy (10 Dec 2026)

- Own resources for step 13: D1 `learn-mcp-step-13-auth` (2 auth migrations), KV `learn-mcp-step-13-cache`, Hyperdrive `learn-mcp-step-13-sales` and `learn-mcp-step-13-enterprise` (query caching off), queues `learn-mcp-step-13-order-imports` and `-dlq`, a Neon branch `step-13` (from `step-12`, auto-delete off, migration 0013 applied to `neondb` and to `stockroom_enterprise`), a new `BETTER_AUTH_SECRET` (passed to `wrangler deploy --secrets-file` from a temporary file that was deleted straight after). Version `7a3d9ecb`.
- Workflow `learn-mcp-step-13-sales-report` is registered and bound as `SALES_REPORT`.
- **Accounts:** I did not sign up again. I copied the rows of `user`, `account`, `organization`, `member` and `tenant` from step 12's D1 into step 13's D1 (not sessions or tokens, which are tied to the old secret). The Neon branch is a fork of step 12, so both companies' data was already there.
- `compatibility_date` is still `2026-12-06`: the pinned workerd does not know later dates (same note as step 12).

## Tests

- New file `test/reports.test.ts`, **46 tests**: the pure parts (merging tallies, top-N with ties, the summary); the Workflow body run on **real Postgres** with a small step emulator (retries, running a step twice, the authority checks, tenant isolation, the dedicated tier); the three tools with a recording Workflow; the whole path tool, run, approve; and **3 tests on the real Workflows engine** (`introspectWorkflowInstance`).
- **Authority at run time:** a test **demotes the approver between approval and publish** and shows the report is **not published** (it ends `refused` with the reason). Another test removes the starter; the same happens.
- **Tenant isolation:** a message with another company's params writes nothing; another company's report ID is "no such report" for status and approve; the planted other-company report is never shown.
- The older test files were changed for the new tools and table: `test/server.test.ts` (27 tools and the annotations), `test/data-matrix.test.ts` (the new table and fixed queries) and `test/tenancy/cross-tenant.test.ts` (probes for the 3 tools).
- `npm run typecheck` is clean.
- **Whole suite (10 Dec 2026, one run on the final code, about 40 minutes): 322 of 323 tests passed, 16 of 17 files.** The one failure was in `test/imports.test.ts` ("RETRIES when the sales database cannot be reached"): the log shows `Postgres connection error: Connection terminated unexpectedly`, a dropped network connection to Neon during the run. The same test failed the same way in an earlier full run and **passed when run on its own both times** (this time 1 of 1). So I did not get "323 of 323 in one run", and I put the failure down to the network, not to the code, but I did not find a deeper cause.
- The tests that wait for the real engine print "uncaught exception" lines (`WorkflowTimeoutError`, `NonRetryableError`). These come from the test engine ending runs on purpose; the tests pass.

## Live test (10 Dec 2026)

Prompts I used (the same in both clients):

```text
Use the learn-mcp-step-13 plugin. Start the 2026 sales report for my company, check its status until it is no longer running, and show me the summary.
```

```text
I am an admin of this company and I approve this report. Approve it, then check until it says published.
```

### Claude (claude.ai, custom connector), sarim's company (shared database)

I removed the step 12 connector (the free plan holds one custom connector) and added the step 13 URL. Report `aa64afa7-6851-4f0f-b39a-50929cc2187f`: Claude said it was not ready yet, then the status check showed the **draft** (139 orders, revenue 4,884,320 PKR, average order 35,138.99, best month September 500,200; top products Sella Rice 10kg, Cooking Oil 5L, Basmati Rice 5kg; top customers Multan Grocers, Karachi Foods, Faisalabad Wholesale) and that an admin must approve within 3 days. After the approval prompt it said **published**, with the same figures.

### ChatGPT (Plugins, custom MCP server), plugin `learn-mcp-step-13`, sarim's company

I added the plugin with OAuth, signed in, chose sarim's company and allowed access. Report `c266aefe-3fbb-4143-9417-27ee8bd30149`: started, checked until "Awaiting admin approval" (139 orders, PKR 4,884,320), approved, then ChatGPT showed "published", workflow status `complete`, published at 10 Dec 2026, 19:22 PKT.

**Proof in Neon (owner query):** both rows are `published`, `approved_by` set, `published_at` set, 1 page, 139 orders, revenue 4,884,320.

### Screenshots

- `claude.png`: the Claude chat from start to published (real capture of the browser pane, converted from JPEG to PNG).
- `chatgpt.png`: two real captures of one ChatGPT chat side by side (left: start and the draft; right: the approval and "published"), joined into one file. Nothing was edited.

### Watching a run, and how a failed step is retried

- **Dashboard:** Cloudflare dashboard, Workers & Pages, **Workflows**, `learn-mcp-step-13-sales-report`. The **Instances** tab lists every run by its ID (the report ID). Open one to see each step (`read-page-1`, `build-report`, `save-report`, `wait-for-approval`, `publish`), its status, how long it took, its output, and the retry attempts with their errors. While waiting for the admin the instance shows as **Waiting** at `wait-for-approval`.
- **Retries:** a step that fails with an error that could pass on another try (for example Neon not reachable) is run again by the engine, up to 4 times, waiting 10 s, then 20 s, then 40 s. The finished steps are **not** run again; their saved results are reused. If all the tries fail, the instance shows **Errored** and the report row is marked `failed` with a plain reason. A `NonRetryableError` (wrong company, refused approver) skips the retries on purpose.
- **Not tested live:** I did not make a step fail on the live engine, and I did not demote an admin on the live system. Both were tested in the test suite (the retry and the demotion), not live.

## Leftovers and things I did not do

- `get_report_status` does not show a publication time in its text (Claude pointed this out); the row has `published_at`. A small improvement for later.
- The first deploys of step 11 left unused resources in my old Cloudflare account; I have not deleted them.
- Step 10's defence video and tag `step-10-done` are still open.

## Reflection

1. **What I learned:** Maine seekha ke Cloudflare Workflows ki madad se long-running sales report background mein generate kar sakte hain aur uska status track kar sakte hain.
2. **What was hard and how I got past it:** Report ko running se awaiting approval aur phir published status tak monitor karna challenging tha, lekin status checks se process samajh aa gaya.
3. **What I will learn next on my own:** Main Cloudflare Workflows mein error handling, automatic retries aur failed jobs ki debugging practically seekhna chahta hoon.
