# Step 18: Deploy and test, my notes

**Live MCP URL (production):** https://learn-mcp-step-18.alikhan41744.workers.dev/mcp

**Staging:** https://learn-mcp-step-18-staging.alikhan41744.workers.dev/mcp (test companies only)

Copied from step 17 on 11 Dec 2026. Production runs version 1.0.1 (`CHANGELOG.md`). `compatibility_date` stays
2026-12-06, like step 17: the pinned workerd stops there.

## What was built

- **Three environments in one `wrangler.jsonc`** (`ENVIRONMENTS.md`): development (local only, with made-up
  `local-` IDs, so a deploy without `--env` reaches nothing real), staging and production. Each deployed one has its
  own Worker, D1, KV, two Hyperdrive configs, Neon branch (`step-18-staging`, `step-18`), three queues, Workflow,
  Durable Objects and secrets. `test/environments.test.ts` fails if any two share a resource or one lacks a binding.
- **Names that follow the environment.** The queue consumers recognise a queue by its suffix (`-order-imports`,
  `-order-imports-dlq`, `-events`) on a `learn-mcp-step-18` name, so staging's queues reach the same handlers. Every
  tool-call log line now carries `environment` and `versionId`.
- **Custom domain: documented, not set up.** There is no domain on the account, and buying one is the client's call.
  `ENVIRONMENTS.md` has the four steps, and the place in `wrangler.jsonc` for the route.
- **Secrets per environment.** New `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` for staging and for production, each
  generated, uploaded with the deploy from a temporary file and deleted, never printed. `secrets.required` makes a
  deploy fail if one is missing.
- **Staging's own test companies** (`npm run staging:setup`): two test users signed up on staging (shared tier and
  dedicated tier), every other company's rows deleted from both staging databases (545 + 496 rows), demo data for
  each, and "ENT " before the enterprise customers' names so a leak is visible.
- **The staging gate.** `npm run staging:isolation` signs both test users in through the real OAuth flow (a script,
  no browser) and runs 14 cross-tenant checks against the deployed staging Worker. `npm run evals:staging` runs the
  step 17 eval against staging and fails when a pass rate drops below `evals/baseline.json`.
- **CI/CD** (`.github/workflows/step-18-ci.yml`): every push runs the architecture check and the tests; a push to
  main deploys to staging, runs the gate, then waits for my approval (the `production` environment) before
  deploying production. The deploy jobs need the GitHub secrets listed in `ENVIRONMENTS.md`.
- **Releases** (`RELEASE.md`): versioning, changelog, gradual rollout, what to watch, rollback, and a practice run.
- **Cross-client test plan** (`TEST-PLAN.md`): every tool and widget, in claude.ai, Claude Desktop and ChatGPT.

## Evidence

**Tests (local, 11 Dec):** the four files step 18 changed, `environments`, `imports`, `events` and `observability`:
**70/70 passed** (`npx vitest run test/environments.test.ts test/observability.test.ts test/imports.test.ts test/events.test.ts`).
The whole suite (about 430 tests) runs one file at a time against Neon from here, which takes hours, so it runs in
CI against a local Postgres instead; a partial local run passed the first 20 tests of `reports.test.ts` before I stopped it.
Typecheck and the architecture check pass.

**CI** ([run 48753688836](https://github.com/sarimofficial/FDE-Hackathon-/actions/runs/48753688836), commit `c607eb6`): **green**. The architecture
check, the typecheck, the cross-tenant suite and every other test passed in the Workers runtime against CI's Postgres.
The three deploy jobs were skipped, as designed, because the GitHub secrets are not added yet.

**Live cross-tenant suite against staging** (`npm run staging:isolation`, 11 Dec):

```
PASS  both test users sign in through OAuth and get a token
PASS  A sees only its own company
PASS  B sees only its own company
PASS  list_orders: A gets rows, none of them B's  (50 customer names)
PASS  list_orders: B gets rows, all of them its own  (50 customer names)
PASS  get_sales_summary: A gets rows, none of them B's  (8 customer names)
PASS  get_sales_summary: B gets rows, all of them its own  (8 customer names)
PASS  open_order_form: B's customer list holds only its own customers  (8 customers)
PASS  A can record an order  (SO-1142)
PASS  B's orders still hold only its own customers after A's write
PASS  A's settings change is saved for A
PASS  B's settings do not have A's change
PASS  a company ID passed as an argument is refused
PASS  a staging token is refused by production's /mcp  (HTTP 401)
14/14 cross-tenant checks passed on staging.
```

The first run passed 8 of 12: the four failures were my script's, not the server's (a `limit` above the tool's
maximum, a missing `sales:admin` scope, and reading an email from a result that has none). No fix loosened a check,
and the last one added a check: B's order-form customer list.

**Eval against staging** (`npm run evals:staging`, Workers AI, `@cf/google/gemma-4-26b-a4b-it`):

```
Part 1: 27/30 passed.
Part 2: 5/5 passed (read-only tools offered: 16).
Gate part1: 27/30 passed, the floor is 80% (baseline 26/30, 2 may drop): PASS
Gate part2: 5/5 passed, the floor is 60% (baseline 4/5, 1 may drop): PASS
```

The step asks for the Claude API in CI. My Claude API account has no credits, so the gate uses Workers AI unless the
`ANTHROPIC_API_KEY` secret is set; the `claude` baseline in `evals/baseline.json` is copied from the Workers AI run
until a Claude run is reviewed.

**Practice gradual rollout and rollback** (`RELEASE.md`, section 5): 1.0.1 uploaded, 10%, then 100%, then rolled
back to 1.0.0 in 6 seconds, then forward again. `wrangler deployments list --env production` shows all five.

## Cross-client test plan

Run 1 (11 Dec 2026) against production 1.0.1, in claude.ai and ChatGPT: **every row run passed** (connect, orders
table, sales chart, order form, the draft confirmation and its refusal, and asking for another company's data). The
row-by-row results, the rows not run yet (Claude Desktop among them) and three follow-ups are in
[`TEST-PLAN.md`](TEST-PLAN.md#results).

## Screenshots

- [`claude.png`](claude.png): claude.ai, the production server's **orders table** widget (`learn-mcp-step-18 · list_orders`), row B1.
- [`chatgpt.png`](chatgpt.png): ChatGPT, the same widget from the same server, row B1, including order SO-1154 that the
  order form placed from claude.ai a few minutes earlier.

The sidebars (chat titles, my name and avatar) are cropped out.

## Project defence

TODO: the link to my recording.

## Reflection

1. Maine seekha ke MCP ke through orders create, manage aur retrieve kar sakte hain.
2. Mushkil company access restrictions aur draft confirmation ko samajhna tha, jise tools use karke solve kiya.
3. Aage main MCP security, authorization aur advanced automation ke baare mein mazeed seekhunga.
