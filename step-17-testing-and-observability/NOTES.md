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
- CI: _to fill in after the first push._

## Live test in Claude and ChatGPT

_To fill in: the manual pass of the eval prompts in claude.ai, Claude Desktop and ChatGPT, and the trace of a tool call in the Cloudflare dashboard._

## Reflection

_Three lines in my own words: what I learned, what was hard and how I got past it, what I will learn next on my own._
