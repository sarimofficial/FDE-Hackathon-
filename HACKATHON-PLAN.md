# FDE Hackathon: Plan and Progress

Personal tracker, kept at the root of my submission repo. It is my own file, so it never conflicts with the bootcamp files. Never put keys, connection strings or tokens in this repo.

- **Deadline:** Sunday 13 Dec 2026, 11:59 PM PKT. Submit once through https://forms.gle/u1m8F7UjDJxk3J9M6, then edit the response as you finish more steps.
- **Folders:**
  - `H:\FDE HACKATHON\hackathon-notes` is my submission repo (`sarimofficial/FDE-Hackathon-`, with `upstream` = `panaversity/learn-mcp`). All step work goes here, and it is what the grader reads. It must be **public**.
  - `H:\FDE HACKATHON\learn-mcp` is the old repo (`sarimofficial/learn-mcp`). It is no longer used.
  - `H:\FDE HACKATHON\upstream-reference` is a read-only copy of panaversity/learn-mcp.
- **Scale of the work:** the bootcamp is 125 to 164 hours in total. 11 days at about 7 hours a day is roughly 75 hours.
- **Target:** reach the **Foundation** level (steps 1 to 4) with quality, then go for **Professional** (steps 1 to 10) if time allows. `fde-hackathon.md` says an outstanding partial submission beats a rushed complete one.

## Daily roadmap

The dates assume about 7 hours a day. Re-plan every evening against this table.

| Date | Work | Gate before moving on |
| --- | --- | --- |
| Wed 2 Dec | Step 00: fork, clone, project setup, 7 checks, NOTES.md. Create the Cloudflare account. | Tag `step-00-done` pushed |
| Thu 3 Dec | Step 01: hello world on Workers, connected to Claude and ChatGPT | Live `/mcp`, both screenshots, `step-01-done` |
| Fri 4 Dec | Step 02: notes tools on KV | `step-02-done` |
| Sat 5 Dec | Step 03: resources and prompts | `step-03-done` |
| Sun 6 to Mon 7 Dec | Step 04: Better Auth, D1, organizations. **Milestone 1.** | Second-AI review, defence video, `step-04-done`, **submit the form** |
| Tue 8 Dec | Step 05: Neon, 3NF schema. Create the Neon account. | `step-05-done` |
| Wed 9 Dec | Step 06: Hyperdrive, forced RLS, data matrix | `step-06-done` |
| Thu 10 to Fri 11 Dec | Step 07: multi-tenancy and the cross-tenant suite | `step-07-done` |
| Sat 12 Dec | Step 08: pgvector search. **Milestone 2.** | Defence video, `step-08-done` |
| Sun 13 Dec | Buffer, final checks, update the form before 11:59 PM | Form shows the last finished step and its live URL |

Do steps 9 and 10 (MCP Apps widgets, then Skills; Milestone 3) only if you finish ahead of schedule.

Steps 20 and 21 (billing and the commercial proposal) don't fit before this deadline. Start the required reading *Sell the work, not the software* anyway, so the business case is ready for the defence and for the selection interview.

## Progress checklist

- [x] **Step 00:** fork, clone in GitHub Desktop, Claude project or Code tab with "never commit or push", 7 checks, NOTES.md, tag. *(Done 3 Dec: commit `d5753b6`, tag `step-00-done` pushed. Claude ran this one commit at my request; noted in NOTES.md.)*
- [x] **Step 01:** hello world (Done 3 Dec: commit `7a0b086`, tag `step-01-done` pushed. Claude ran this commit at my request; noted in NOTES.md.)
- [x] **Step 02:** tool design (Done 3 Dec, a day early: notes tools on KV, tested in Claude and ChatGPT, tag `step-02-done`. Claude ran this commit at my request; noted in NOTES.md.)
- [x] **Step 03:** resources and prompts (Done 3 Dec, two days early: notes as `note://` resources, `summarize_notes` prompt, tags; tested in Claude and ChatGPT, tag `step-03-done`.)
- [x] **Step 04:** auth, plus defence video (milestone) (Done 4 Dec: Better Auth on D1 with companies and roles, per-user notes, CIMD sign-in tested in Claude and ChatGPT, defence video https://youtu.be/Nsrvr2-pqhk, tag `step-04-done`.)
- [x] Form submitted (after step 04) (Done 4 Dec, with Step 04 as the last step; to be edited as later steps finish.)
- [x] **Step 05:** relational databases (Done 4 Dec: Neon sales schema normalized 1NF to 3NF, read-only tools as the SELECT-only `stockroom_app` role, tested in Claude and ChatGPT, live at https://learn-mcp-step-05.mrsarimofficial.workers.dev/mcp, tag `step-05-done`.)
- [x] **Step 06:** Neon production (Done 7 Dec: Hyperdrive with caching off, forced row-level security on 10 tables as `stockroom_app` with no BYPASSRLS, `list_orders` with a cursor, `get_sales_summary` and `create_order`, data matrix and query check catch all three planted bugs, 51/51 tests, tested in Claude and ChatGPT, live at https://learn-mcp-step-06.mrsarimofficial.workers.dev/mcp, tag `step-06-done`.)
- [x] **Step 07:** multi-tenancy (Done 8 Dec: one tenant context per request, a tenant router to a dedicated `stockroom_enterprise` database through its own Hyperdrive and role, per-company settings cached in KV, invite and remove member tools, cross-tenant suite catches a planted leak, 113/113 tests, one account in a shared and a dedicated company tested in Claude and ChatGPT, live at https://learn-mcp-step-07.mrsarimofficial.workers.dev/mcp, tag `step-07-done`.)
- [x] **Step 08:** semantic search, plus defence video (milestone) (Done 9 Dec: policy passages and product descriptions in pgvector under forced RLS, bge-m3 on Workers AI, `search_sales_policy` cites document and line or abstains below 0.55, `find_products` and admin-only `add_policy_document`, retrieval eval 10/10 found and 2/2 abstained in CI, HNSW with strict iterative scan, 152/152 tests, Claude on Sarim Enterprise (5%) and ChatGPT on sarim's company (10%) for the same question, live at https://learn-mcp-step-08.mrsarimofficial.workers.dev/mcp, defence video https://youtu.be/S_mmXpm2O7w, tag `step-08-done`.)
- [x] **Step 09:** MCP Apps widgets (Done 9 Dec: orders table, sales chart and order form in React as self-contained `ui://` resources, `open_order_form` added and `create_order` called from the form through the host with the same token, 177/177 tests, Claude on sarim's company and ChatGPT on Sarim Enterprise each placed an order (SO-1142 in each company) and saw only their own data, live at https://learn-mcp-step-09.mrsarimofficial.workers.dev/mcp, tag `step-09-done`.)
- [ ] Stretch: **Step 10** (Skills over MCP), plus defence video *(In progress 10 Dec, defence video still to do: shared `monthly-sales-review` skill and a per-company `company-playbook` skill with admin-only `update_company_playbook`, deployed at https://learn-mcp-step-10.mrsarimofficial.workers.dev/mcp. Checked in the MCP Inspector, Claude (sarim's company) and ChatGPT (Sarim Enterprise): each company's playbook stays separate, and neither client loaded the skills, so the playbook came through `get_company_playbook`. ChatGPT first rejected the tools because of a schema pattern, fixed and redeployed. Last full test run 228/229 (one dropped Neon connection, that file passed 43/43 on its own); the playbook and skills files passed 44/44 after the fix, and the whole suite was not run again. Screenshots and Reflection are in NOTES.md. Left: defence video, tag `step-10-done`, form.)*
- [ ] Form updated with the final step and its live URL (9 Dec: submitted from my Chrome with Step 8, https://learn-mcp-step-08.mrsarimofficial.workers.dev/mcp and the defence video. No receipt email had arrived yet. 9 Dec, later: I updated it to Step 9 with https://learn-mcp-step-09.mrsarimofficial.workers.dev/mcp, same defence video, and submitted it myself. The form page showed no "Edit your response" link, so this may be a second row, with Step 9 the latest. 11 Dec: updated to Step 14 with https://learn-mcp-step-14.nmovie995.workers.dev/mcp and submitted by me. 11 Dec, later: updated to Step 15 with https://learn-mcp-step-15.nmovie995.workers.dev/mcp through "Edit your response" (the same response, no new row), and "Your response has been recorded" showed. The video field is still empty. To update again with the Step 15 video, and after the final step.)
- [x] **Step 11:** per-user state with Durable Objects (Done 10 Dec: a SQLite-backed `UserState` Durable Object per person, named `org:<orgId>:user:<userId>` from the token, holds the draft order and an exact limit of 20 writes a minute on every tool that is not read-only, plus an alarm that clears drafts untouched for 24 hours. New tools `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft` (it uses the `create_order` code and clears the draft only after the order is saved). 12 new tests, including 30 truly simultaneous calls with exactly 20 let through; the first full run was 242/243 (the old tool-count test, fixed and passing on its own; the whole suite was not run again). Deployed on a new Cloudflare account at https://learn-mcp-step-11.nmovie995.workers.dev/mcp. Claude (SO-1142) and ChatGPT (SO-1143) each built a draft over two messages, saw it in a new chat and submitted it on sarim's company; in ChatGPT the server let exactly 20 of 25 parallel writes through and refused the rest, while ChatGPT's own summary wrongly said none ran. Tag `step-11-done`.)
- [x] **Step 12:** background work with Queues (Done 10 Dec: new admin-only ulk_import_orders checks a CSV, records an import and puts the rows on a Cloudflare Queue in batches of 50, each message in the tenant envelope, and answers at once with an import ID; a consumer in the same Worker re-checks the person's membership and role in D1 right before each write, writes orders through the tenant router (row-level security) in one transaction per message, is idempotent by import ID and row number, records failed rows with a reason, and retries only what another attempt could fix; a dead-letter queue with its own consumer marks the rows of a message that gave up as failed so the import still finishes; get_import_status shows only the caller's own imports in a small answer. 34 new tests (including a person removed or demoted mid-import and other-company envelopes); the first whole-suite run was 276 of 277 (one dropped Neon connection in the widgets file, which passed 25 of 25 alone) and the changed files were run again (34 of 34 and 130 of 130), the whole suite was not run again in one go. Deployed at https://learn-mcp-step-12.nmovie995.workers.dev/mcp on its own D1, KV, Hyperdrive, queues and Neon branch step-12. sample-orders.csv (13 rows, 5 bad) gave 8 created and 5 failed in Claude (sarim's company) and in ChatGPT (Sarim Enterprise, dedicated database), checked in Neon. Reflection written by me. Tag step-12-done.)
- [x] **Step 13:** durable jobs with Cloudflare Workflows (Done 10 Dec: `start_sales_report` starts a Workflow that reads a year of Neon orders in pages, builds totals by month, product and customer, saves a draft and waits for an admin (`step.waitForEvent`); `get_report_status` shows progress and `approve_report` (admin only) sends the approval. The tenant envelope is the Workflow params, every step goes through the tenant router, and right before publishing the Workflow re-checks the approver is still an admin and the starter still a member. Live at `https://learn-mcp-step-13.nmovie995.workers.dev/mcp`, tested in Claude and ChatGPT. Commit `db206bc`, tag `step-13-done` pushed.)
- [x] **Step 14:** long-running work with Tasks (10 and 11 Dec: the step 13 report Workflow is offered through the MCP Tasks extension, with task ID = Workflow instance ID = report ID, checked under the caller's company. `tasks/get` gives status, progress and the finished report, `tasks/update` takes the person's answer and `tasks/cancel` terminates the run; a report over more than one year waits at `input_required` for the same person, who must still be a member, or is cancelled with a reason. New `generate_sales_report` and a TaskStatus widget; `start_sales_report` and `get_report_status` stay as the fallback. Every test has passed, but not in one run (a Neon connection drop broke the first full run). Live at `https://learn-mcp-step-14.nmovie995.workers.dev/mcp`. Neither Claude nor ChatGPT declares Tasks yet, so both took the fallback and showed the widget. Commit `15e0c68`, tag `step-14-done` pushed on 11 Dec. Form updated to Step 14 and submitted by me on 11 Dec.)
- [ ] **Step 15:** Events, plus defence video (milestone) *(11 Dec: `order.created` and `sales.threshold_reached` are written to an outbox table in the order's own transaction, so a rolled-back order sends nothing. They are handed to the queue `learn-mcp-step-15-events` after the commit, and a cron sweep every 10 minutes (service identity `outbox-sweep`) sends any that were missed. Subscriptions live in one `CompanyEvents` Durable Object per company (`org:<orgId>`). The queue consumer re-reads each event under the company's row-level security and re-checks each subscriber's membership in D1 before a signed webhook. The Events extension methods (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`; no push) and the fallback tool `list_recent_events`. 19 new tests, including another company's events never delivered or shown, and a duplicate delivery sent once. The whole suite passed 380/380 in one run before my last change (the `list_recent_events` text); after it, the events and server files passed 62/62, and the whole suite was not run again. Live at `https://learn-mcp-step-15.nmovie995.workers.dev/mcp`: in Claude and ChatGPT both events fired (SO-1152 past PKR 140,000, SO-1153 past PKR 150,000) and `list_recent_events` showed them. Following the event's next step showed the sales chart widget in ChatGPT and started the report task in Claude. Claude has no Events support and ChatGPT supports them only in Work chats, so no client subscribed. Reflection written by me. Code committed and pushed on 11 Dec. Form updated to Step 15 and submitted on 11 Dec, with the video field still empty. Left: defence video (link in NOTES.md and the form), tag `step-15-done`.)*
- [ ] **Step 16:** security hardening *(11 Dec: threat model and fixes in `SECURITY.md`, each fix with its test. The server checks the token's issuer, audience, expiry and client app itself, needs a scope per tool and per Tasks or Events method, and asks for a typed word (REMOVE, PUBLISH, IMPORT, CLEAR, REPLACE) before every destructive tool. It uses elicitation where the client supports it and a sealed two-call token where it does not. Inputs are strict, company text is quoted and cleaned of hidden characters, limits are per person, and every call goes to an audit log. Deployed on a second Cloudflare account at https://learn-mcp-step-16.alikhan41744.workers.dev/mcp. Live test in Claude and ChatGPT: a planted prompt-injection customer changed nothing, another company's report was refused, and the server kept working (`claude.png`, `chatgpt.png`). Still to do: the full test run, the Reflection in my own words, the tag and the form.)*
- [ ] After the deadline: **Steps 17 to 20**, then **Step 21: ShelfSense AI** (see [PLAN.md](PLAN.md))

## ShelfSense AI: my Step 21 capstone

The product plan, the decisions behind it, the risks and the remaining tasks are in [PLAN.md](PLAN.md).

## Every finished step needs

The grader looks for each of these:

- The code in the step folder.
- `NOTES.md`, with the live `/mcp` URL at the top and the three reflection lines at the end.
- `claude.png` and `chatgpt.png` in the step folder.
- A `step-NN-done` tag, pushed.
- No secrets anywhere in git.

## Rubric reminders

These are from `SUBMITTING.md` §9:

- **Score:** each step is out of 10 and passes at 7.
- **Points:** Claude 2, ChatGPT 2, builds what the step asks 2, design 1, security and tenant isolation 2, NOTES 1.
- **Automatic fails:** a cross-tenant leak, an unrotated committed secret, an unreachable server, or copied code.
- **Milestone defence:** a pass-or-fail video of up to 5 minutes covering four things:
  - it works;
  - one tool end to end;
  - one tenant-isolation decision;
  - one change you made to what Claude proposed.
