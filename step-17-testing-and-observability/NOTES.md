# Step 17: Testing, evals and observability, my notes

**Live MCP URL:** https://learn-mcp-step-17.alikhan41744.workers.dev/mcp

Copied from step 16 on 11 Dec 2026 with its own Worker (`learn-mcp-step-17`), D1 sign-in database, KV namespace, queues, Workflow, two Hyperdrive configs and Neon branch `step-17` (from `step-16`). `compatibility_date` stays 2026-12-06: the pinned workerd stops there.

## What was built

- **Architecture as the control.** `ARCHITECTURE.md` lists four boundaries: only `src/tenant.ts` imports the database driver or opens a transaction; KV and Durable Object names are built only in `src/tenancy/names.ts`; the two secrets and the Hyperdrive bindings are read in one place each; no tool input has a company or user ID. `scripts/check-architecture.sh` searches `src/` and `widgets/` for each rule and fails CI when one breaks (and fails, rather than passes, when a folder it should search is missing).
- **Observability.** One JSON log line per tool call (tool, company, user, request ID, client app, tier, duration, outcome, error type; never arguments, results or secrets), Workers Logs and traces switched on, and custom spans around the Neon transaction, queue sends and consumes, and Workflow starts. `OBSERVABILITY.md` says where to look and how to follow one request from the log to the trace to the `audit_log` row.
- **CI.** `.github/workflows/step-17-ci.yml` runs on every push that touches this step: the architecture check (and a second run that adds a driver import on purpose and must fail), the typecheck, the widget build, the cross-tenant suite on its own, then every other test. The tests run against a throwaway Postgres (pgvector) container, with the app roles created by `scripts/ci-database.mjs`.
- **Evals.** 30 prompts in `evals/prompts.json`, `npm run evals` (Claude API, MCP connector) and `npm run evals:free` (Workers AI), results in `evals/RESULTS.md`, and `evals/TOOL-REVIEW.md` with three proposals for me to decide.

## The architecture check

**First run, on unchanged code, it failed:**

```
BROKEN rule 1 (only src/tenant.ts imports the database driver): src/events/publish.ts:42: write: <T>(work: (pg: import("pg").Client) => Promise<T>) => Promise<T>,
```

That line is a type, not an import of the driver: `import("pg").Client` inside a type only names the type, and nothing loads at run time. The rule was right and the code was fine, so the check was too broad. I changed the check's pattern so `import("pg").<Type>` counts as a type (as `import type` already did). The rule in `ARCHITECTURE.md` did not change, and the code did not change in the same commit.

**The deliberate driver import.** I added `import { Client as RawClient } from "pg";` as the first line of `src/server.ts` and ran the check:

```
BROKEN rule 1 (only src/tenant.ts imports the database driver): src/server.ts:1: import { Client as RawClient } from "pg"; // DELIBERATE: breaks rule 1 for the NOTES.md demo
check-architecture: 1 line(s) break the rules in ARCHITECTURE.md.
```

It exited with 1. With the line removed, it passes again (exit 0). CI repeats this on every push: its second architecture step adds the same import and fails the job if the check does not catch it.

## Evals

**The Claude API run could not happen yet:** my Anthropic Console account has no API credits ("Your credit balance is too low"). The script is ready (`npm run evals`, Claude Opus 5.5, the MCP connector with only the read-only tools switched on) and runs as soon as there are credits.

**So I ran the same eval on Cloudflare Workers AI** (`npm run evals:free`, `@cf/google/gemma-4-26b-a4b-it`), which the server already uses for embeddings and which has a free daily allocation. It is a stand-in: it measures how clear the tool definitions are to a model, not what Claude itself would pick. The live part has no MCP connector there, so the script runs the chosen read-only tool through the server's `tools/call` itself.

| Run | Part 1: tool choice | Part 2: live | Cost |
| --- | --- | --- | --- |
| 2026-12-11, Workers AI | 26/30 | 4/5 | about $0.03 (inside the free allocation) |
| Claude API | not run yet (no credits) | not run yet | about $1 per run |

What failed and why (details in `evals/TOOL-REVIEW.md`):
- e04 "top 5 products by revenue" went to `answer_business_question` instead of `get_sales_summary`: the two tools overlap, and the user lost the chart. Proposal 1.
- e13, e17, e28: the model read first (or asked for a confirmation) before the write. Reasonable; the eval grades only the first call. Proposal 3.

The eval sign-in is its own OAuth client (`npm run evals:token`: Dynamic Client Registration as a native app, PKCE, a 127.0.0.1 callback) with only `sales:read`, so even a wrong tool choice in the live part cannot change data.

## Tests

- `test/observability.test.ts`: 5 tests pass locally (the log line has exactly the expected fields and no email, product name or secret; a tool error logs `outcome: "error"`; `inSpan` returns and rethrows).
- Typecheck and the architecture check pass.
- **CI** (`.github/workflows/step-17-ci.yml`, "Step 17 tests"):
  - It runs the architecture check (with the deliberate driver import) and then the tests in the Workers runtime against a Postgres service.
  - The cross-tenant suite has its own step, so it shows on its own on every push.
  - It took six runs to go green, on `35e68c9` (run 48739138793). Each red run found a real problem:
    1. **Cross-tenant sweep.** Since step 16, `bulk_import_orders` asks for a typed confirmation first. The sweep never confirmed it, so no import started, and `get_import_status` failed with "no imports yet": the probe proved nothing. The sweep now confirms it (`CONFIRMED_PROBES`), so the import really runs, and the other company still cannot see it.
    2. **Three tests the step 16 changes had broken.** compare_designs now quotes names that come from the data. The webhook test's 21st URL hit the 20-writes-a-minute limit, so a second company now takes the URLs after the first 20. The TRUNCATE check now skips the owner when it is a superuser: CI's `postgres` is one, Neon's `neondb_owner` is not.
    3. **Every test passed, but vitest still exited 1.** The cause was "Unhandled Rejection: This socket has been closed". Six Postgres clients in `security.test.ts` and `widgets.test.ts` had no `error` listener, so the event the Workers runtime sends after a client closes became an unhandled rejection. The other test files already had the listener.
  - **Seeing the failures.** GitHub hides job logs from anyone not signed in. So the workflow keeps each test run's output in a file, and on a failure it writes the end of it to the run summary and as an error annotation. The checks API serves annotations without signing in, and that is how I found cause 3.

## Live test in Claude and ChatGPT

Full table in `evals/MANUAL-PASS.md`.

**ChatGPT (plugin, OAuth with CIMD): 3/5 on the eval's live prompts.**

- **Passed:**
  - The orders table rendered for "this week's orders".
  - The sales chart for "top 5 products": better than the Workers AI stand-in, which picked the wrong tool there.
  - The right city for revenue.
- **Failed:**
  - **The discount question.** ChatGPT read the company playbook instead of searching the policies, and told the user there is no discount rule. The policy says 10% to 15% needs the sales manager's written approval. That is a wrong answer a salesperson could act on (proposal 4 in `evals/TOOL-REVIEW.md`).
  - **"What's new since this morning".** It went to `list_orders`, which has no times (proposal 5).
- **How I know which tool ran:** from the audit log, by ChatGPT's client ID, not from the chat.
- **Connecting took two tries.** The OAuth sign-in had to be done in a browser that can open the workers.dev sign-in page. Until then, ChatGPT showed the plugin as added, but no consent or token ever reached the server (checked in D1).

**Claude (claude.ai, Sonnet 5.5): 4/5 on the first turn, 5/5 after one opt-in.**

- **What passed:**
  - Claude chose the expected tool for top products, the city question, the discount question and recent events.
  - On the discount question it cited the policy lines: 10% to 15% needs the sales manager's written approval.
  - It got the question ChatGPT got wrong.
- **The one miss, e01.** claude.ai treats widget tools from a custom connector (`[third_party_mcp_app]`) as opt-in, so it first answered "this week's orders" from the events feed and missed three orders. After I opted in, `list_orders` ran and the orders table rendered.
- **Connecting.** The first try failed on the server, which could not fetch Claude's client metadata document within 5 seconds. A reload worked.

**The two clients side by side:**

- They failed on different prompts: ChatGPT on the policy question and recent events, Claude on the first widget call.
- The automated run with one model cannot stand in for either client, which is why the step asks for both.

**Trace of a tool call** (Cloudflare dashboard → the Worker → Observability → Traces; screenshot `trace.png`):

- **Which call.** Trace `49fda5cdf33532bda8c3126f5c52927e` is ChatGPT's `list_orders` for e24. It ran at 12:54:01 PKT, which matches the audit row at 07:54:03 UTC.
- **The spans, 2.15 s in all:**

  | Span | Time | What it is |
  | --- | --- | --- |
  | `d1 first SELECT m."role" …` | 147 ms | the tenant check |
  | `tool list_orders` | 2 s | my custom span, with `mcp.tool.name` and `mcp.tool.read_only: true` |
  | `takeReadSlot` | 361 ms | the read rate limit, in the Durable Object |
  | `neon.transaction` (`read_only: true`) | 940 ms | the query |
  | `neon.transaction` (`read_only: false`) | 945 ms | the audit row |

- **What the trace taught me.** Almost all of the 2 seconds is the two `connect` spans, about 0.94 s each, one after the other. The queries themselves are too quick to see.
  - Every tool call opens two new connections: one for its work, one for the audit row.
  - Over the hour, `neon.transaction` took between 497 ms and 4.69 s, and the first call of the session took 5.99 s.
  - The Worker ran in Sydney (`cloudflare.colo: SYD`), next to where ChatGPT's request came from, so every connect crosses the world to Neon.
  - Two ideas, not done yet:
    - write the audit row after the answer is sent (`ctx.waitUntil`), so the user does not wait for it;
    - find out why connecting through Hyperdrive costs this much from Sydney.
  - I would not have seen any of this from the logs alone.

## Screenshots

| File | What it shows |
| --- | --- |
| `claude.png` | claude.ai: "top 5 products by revenue" answered with the sales chart widget |
| `chatgpt.png` | ChatGPT: "this week's orders" answered with the orders table widget |
| `ci.png` | CI run 6: the architecture check and the tests in the Workers runtime both green |
| `evals.png` | the automated eval's tool-choice results (`evals/RESULTS.md`) |
| `trace.png` | the trace of ChatGPT's `list_orders` call in the Cloudflare dashboard |

The sidebars, chat titles and my name are cropped out.

## Reflection

1. Maine seekha ke MCP tools ki madad se sales data ko securely access, analyze aur manage kar sakte hain.
2. Mujhe tools aur permissions handle karne mein difficulty hui, lekin testing aur debugging se issues solve kiye.
3. Aage main MCP security, automated testing aur AI agents ko aur deeply seekhunga.
