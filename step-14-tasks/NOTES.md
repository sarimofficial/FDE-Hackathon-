# Step 14: Long-running work with Tasks, my notes

**Live MCP URL:** https://learn-mcp-step-14.nmovie995.workers.dev/mcp

The step 13 server, copied as `learn-mcp-step-14`, now offers the year-end sales report as an **MCP Task** (the `io.modelcontextprotocol/tasks` extension). The step 13 Workflow is the engine behind it: the **task ID is the Workflow instance ID is the report ID**. A client that supports Tasks gets a task back from `generate_sales_report` and follows it with `tasks/get`, answers it with `tasks/update` and stops it with `tasks/cancel`. A client that does not support Tasks still works through the step 13 tools (`start_sales_report`, `get_report_status`). A report over more than one year stops at `input_required` and asks the person to confirm before it reads any order.

## What was built

| Piece | Where |
| --- | --- |
| The Tasks extension: the server declares `extensions["io.modelcontextprotocol/tasks"]` and handles `tasks/get`, `tasks/update` and `tasks/cancel`. A request from a client that did not declare the extension is refused with `-32021` (missing client capability) | `src/tasks.ts` |
| Tool `generate_sales_report` (adds data, inputs `year` and `years` 1 to 3). With a Tasks client it returns a task (`resultType: "task"`, the task ID, status, `pollIntervalMs` 3000). Without one it answers like `start_sales_report` (report ID, `queued`), and a report over more than one year is refused with a clear reason and nothing started | `src/server.ts` |
| Report status to task status: queued and running → `working` (with the stage and progress as the status message); `awaiting_confirmation` → `input_required` with an elicitation form (`confirm_large_report`, one yes/no field); a draft waiting for approval or a published report → `completed` with the report as the result; refused or expired → `completed` with `isError`; cancelled → `cancelled`; failed → `failed` with a generic error | `src/tasks.ts` (`taskView`) |
| `tasks/get`: looks the task up in Neon **under the caller's company** (row-level security). Another company's task ID, or one that does not exist, gives the same `-32602 No such task`. The engine is never asked about an ID the caller does not own | `src/tasks.ts` |
| `tasks/update`: only the person who started the report may answer. The answer is sent to the Workflow as the event `report-confirmation`, carrying the answering person's tenant envelope | `src/tasks.ts` |
| `tasks/cancel`: only the starter or a company admin. It marks the report `cancelled` with a reason, then **terminates the Workflow run** | `src/tasks.ts` |
| The Workflow waits for the confirmation (`step.waitForEvent`, 1 day) after counting the orders and before reading any of them. It goes on only if the answer is a yes **from the same company and the same person who started it**, and that person is **still a member** (re-checked in the database at that moment). Otherwise the report is cancelled with a clear reason: "did not come from the person who started", "no longer a member", "said no", or no answer in time | `src/reports/workflow.ts` |
| Migration `0014_report_tasks.sql`: the `years` column (1 to 3), the new statuses `awaiting_confirmation` and `cancelled`, `orders_total`, under the same forced row-level security | `db/migrations/0014_report_tasks.sql` |
| **TaskStatus widget** (MCP Apps, React, `ui://stockroom/report-task.html`), linked to `generate_sales_report` and `get_report_status`. It shows a progress bar while the report runs, the confirmation note when it waits for the person, the reason when it stops, and the finished report (totals, a bar per month, top 3 products). It checks `get_report_status` every 3 seconds through the host (same token) until the report settles | `widgets/report-task/`, `src/widgets.ts` |

## Tests

- New file `test/tasks.test.ts`, **25 tests**:
  - the capability: a client without the extension is refused (`-32021`);
  - each report status mapped to its task status;
  - **a foreign task ID is refused alike for get, update and cancel**: same error as an ID that does not exist;
  - only the starter may answer, and only the starter or an admin may cancel;
  - **cancel terminates the Workflow run** (the recording Workflow shows `terminate()` was called) and leaves the report `cancelled`.
- `test/reports.test.ts`, **9 new tests** for the confirmation wait:
  - yes, no, and no answer in time;
  - **the starter removed from the company while the report waits: cancelled with "no longer a member", and no order is read**;
  - an answer from a colleague or from another company's person: cancelled;
  - answers that are not a valid confirmation;
  - cancelled while the answer was on its way;
  - every step run twice gives the same result;
  - a one-year report never waits.
- `test/widgets.test.ts`: the fourth widget and its pure helpers. `test/server.test.ts`: 28 tools. `test/tenancy/cross-tenant.test.ts`: `generate_sales_report` added to the sweep.
- `npm run typecheck` is clean.
- **Results (10 and 11 Dec 2026). Every test has passed, but not all in one run:**
  - The first whole-suite run (361 tests) lost its Neon connection halfway: 117 failed with "Connection terminated" or "sales database could not answer". The 10 files that ran before that passed (110 tests).
  - I ran the other 8 files again in three batches.
  - `tasks`, `widgets` and `imports`: 87 of 88. The one failure was a database timeout; that test passed when run on its own.
  - `reports`, `server`, `data-matrix`, `playbook` and `cross-tenant`: 160 of 163. The 3 failures were mistakes in my tests, not in the code. A two-year report also counts the boundary order on 31 Dec 2025, so 31 orders and not 30, and the Workflow params now carry `years: 1`. I fixed the tests and the 3 passed.
  - So I did not get "361 of 361 in one run".

## Deploy (10 Dec 2026)

- Own resources for step 14:
  - D1 `learn-mcp-step-14-auth` and KV for the cache.
  - Hyperdrive `learn-mcp-step-14-sales` and `learn-mcp-step-14-enterprise`, query caching off. I took step 13's IDs out of `wrangler.jsonc` first, so the script created new configs and did not change step 13's.
  - A Neon branch `step-14`, from `step-13`, set to never expire. Migration 0014 was applied to `neondb` and `stockroom_enterprise`.
  - Queues and the Workflow `learn-mcp-step-14-sales-report`.
  - A new `BETTER_AUTH_SECRET`, passed to `wrangler deploy --secrets-file` from a temporary file that was deleted straight after.
- Version `55120cfb`. `compatibility_date` is still `2026-12-06` (the pinned workerd does not know later dates, as in steps 12 and 13).

## Live test (10 and 11 Dec 2026), sarim's company

Prompts (the same in both clients):

```text
Call generate_sales_report for year 2026 and show me the report task status until it finishes.
```

```text
Now call generate_sales_report with year 2026 and years 2. Quote exactly what the server answers.
```

### Client matrix: who supports Tasks today

| Client | Tasks extension | What happened |
| --- | --- | --- |
| ChatGPT (Plugins, custom MCP server `learn-mcp-step-14`) | **Not declared** | `generate_sales_report` took the fallback: report `029fc3bf-c7ed-45bf-b51c-eeefaf70d619` started, `get_report_status` showed the TaskStatus widget with the draft (139 orders, PKR 4,884,320, PKR 35,139 per order, top products Sella Rice 10kg, Cooking Oil 5L, Basmati Rice 5kg). The two-year request was refused with the server's message and nothing was started. |
| Claude (claude.ai, custom connector `learn-mcp-step-14`) | **Not declared** | Same as ChatGPT: report `81cbb7c1-8490-4bf0-980d-033b8e07d1de`, the TaskStatus widget under "learn-mcp-step-14 · get_report_status" with the same draft. The two-year request was refused the same way. |

Neither client sends the Tasks capability yet, so the live servers took the fallback path. The task path is tested in `test/tasks.test.ts`, which sends the capability the way a Tasks client would:
- `tasks/get`, `tasks/update` and `tasks/cancel`;
- the `input_required` confirmation form;
- the foreign-ID refusal;
- cancel terminating the run.

I will try the task path live again when a client lists Tasks on https://modelcontextprotocol.io/extensions/client-matrix.

A note on the setup: Claude was first still connected to step 13 under the name "Nmovie995 MCP" and called the step 13 server. I checked the report ID in Cloudflare: it was in step 13's Workflow, not step 14's. I then removed that connector and added the step 14 URL. After that, Claude's sign-in shows in step 14's D1. That step 13 run (`1fb4ee94…`) is only a draft and expires by itself.

### Screenshots

- `chatgpt.png`: the TaskStatus widget in ChatGPT (real capture of the browser pane, converted from JPEG to PNG).
- `claude.png`: the TaskStatus widget in Claude, under "learn-mcp-step-14 · get_report_status" (real capture, converted from JPEG to PNG).

## Leftovers and things I did not do

- The task path (`tasks/*`, the confirmation form, cancel) was not tested live, because no client I use supports Tasks yet (see the client matrix above).
- I did not get one whole-suite run with every test passing (see Tests).

## Reflection

1. **What I learned:** Step 14 mein maine seekha ke long-running tasks ko MCP ke through manage kaise karte hain aur report ID se status check kaise karte hain.
2. **What was hard and how I got past it:** Mushkil ye thi ke Claude aur ChatGPT mein Tasks support available nahi tha, lekin fallback workflow aur testing ke through issue solve kiya.
3. **What I will learn next on my own:** Aage main MCP Tasks, automation aur error handling ko aur deeply seekhna chahta hoon taake reliable AI agents bana sakoon.
