# Step 19: Generative UI dashboard, my notes

**Live MCP URL (production):** https://learn-mcp-step-19.alikhan41744.workers.dev/mcp

Copied from step 18 on 11 Dec 2026. Production runs version 1.1.0 (`CHANGELOG.md`), Worker version `2523b586`.
Step 19 has no staging environment: its resources are production only (`ENVIRONMENTS.md`), because the account's
Hyperdrive limit (10 configs) is used up by earlier steps.

## What was built

- **One new tool, `show_dashboard`** (read-only). The model reads the user's intent and picks 1 to 6 panels from an
  approved list; the server fills each panel with the caller's company's data; the widget draws only the kinds it
  knows. This is the "approved parts" pattern (book lesson 20.10): the model chooses *what* to show, never *how* the
  data is fetched or drawn. The full intent table, the panels and the reasons are in [`DASHBOARD.md`](DASHBOARD.md).
- **Eight panel kinds:** `kpis` (revenue, orders, average order, customers, each against the period just before),
  `trend` (revenue by month, with an optional straight-line estimate for 1 to 3 months), `ranking` (by product,
  customer, category or city), `orders`, `quiet_customers`, and the person's own `draft`, `imports` and `reports`.
- **The forecast is deliberately plain:** a least-squares line through full months only (a part month would pull it
  down), never below zero, refused with fewer than 3 full months, and the widget draws estimates as dashed bars with
  "Dashed bars are an estimate, not sales." The tool description tells the model to say so too, and it did in both
  clients.
- **A shared widget library** (`widgets/shared/components.tsx`): KpiCard, ColumnChart, BarList, DataTable and
  NumbersTable. The step 09 sales chart now uses the same parts, so both widgets look alike.
- **The `monthly-sales-review` skill** now calls `show_dashboard` once instead of `get_sales_summary` three times, and
  falls back to the old way on a server without the dashboard.
- **20-prompt eval suite** (`evals/dashboard-prompts.json`, `npm run evals:dashboard`): 14 intents that should get a
  dashboard (some in Roman Urdu) and 6 near misses that should get another tool.

## Generative UI vs the fixed widgets (my retrospective)

| | Fixed widgets (steps 09 to 18) | Generative dashboard (step 19) |
| --- | --- | --- |
| Who decides the screen | me, at build time: one tool, one widget | the model, per question, from approved panels |
| "How did we do last quarter?" | three `get_sales_summary` calls, three charts, the model stitches the text | one call, one screen: KPIs, trend, rankings |
| New question type | new tool or widget, new deploy | often just a different panel mix, no deploy |
| Risk | low: the screen is always the same | the model can pick the wrong mix, so evals matter more |
| What stays fixed | everything | data access, tenant scoping, panel kinds and drawing |

The model gets freedom only over the choice of panels. It never writes SQL, never names a company, and never sends
markup: an unknown kind is refused by the schema, and the widget would show a note for it anyway. The fixed widgets
are still the right answer for one view (a chart of one grouping), a list to page through, or an order to enter, and
the near-miss evals check that the model still picks them.

## Evidence

**Checks (local, 11 Dec):** typecheck (Worker and widgets) and `scripts/check-architecture.sh` ("all 4 rules hold")
pass. The widget build makes 5 widgets; the dashboard is 457.5 KB, under the 512 KB budget.

**Tests:** `dashboard`, `server`, `widgets`, `data-matrix` and `skills`: **109/109 passed** in the Workers runtime.
The first run had 3 failures, and neither was a server bug:
- two forecast tests used 28 March as the last day of March, so March counted as a part month and the forecast
  (correctly) refused. The fixture now uses each month's real last day;
- the skill wrote `quiet_customers` in backticks, and the skill test reads every backticked snake_case word as a tool
  or argument name. It now says `kind: "quiet_customers"`.

**Cross-tenant suite** (`test/tenancy/cross-tenant.test.ts`): two new `show_dashboard` probes cover all eight panel
kinds, so the dashboard is in the sweep that checks no company sees another's rows. Against Neon from here the suite
is too slow to finish (as in step 18), so I stopped the local run; it runs in CI (`step-19-ci.yml`) on every push.
**CI, 11 Dec 2026 (commit `0ebd3ab`):** both jobs pass, the architecture check and the tests in the Workers runtime
(the cross-tenant suite, then every other file). Before that, CI had failed on every push because the `environments`
test wanted real staging IDs; it now accepts the documented `staging-not-provisioned-in-step-19` marker for staging
only, and production still needs real IDs.
The dashboard also takes no company or user ID as input: the schema refuses `org_id` in a panel
(`test/dashboard.test.ts`), and the architecture check's rule on tool inputs passes.

**Eval** (`npm run evals:dashboard`, Workers AI `@cf/google/gemma-4-26b-a4b-it` standing in for Claude, against
production). My Claude API account has no credits, the same as in step 18.

| Run | Result | What changed |
| --- | --- | --- |
| 1 | **16/20** ([`evals/DASHBOARD-RESULTS-run1.md`](evals/DASHBOARD-RESULTS-run1.md)) | first run |
| 2 | **20/20** ([`evals/DASHBOARD-RESULTS.md`](evals/DASHBOARD-RESULTS.md)) | `show_dashboard`'s description only |

Run 1's four failures all came from the model splitting one question into several calls, or leaving a panel out:

- d04 "What needs my attention today?": a dashboard, but without the draft panel;
- d07 "Compare our cities and product categories": two `answer_business_question` calls;
- d09 "Mera draft order, meri aakhri import aur meri sales report…sab ek jagah dikhao": three separate status tools;
- d14 "top 10 customers and top 10 products": `get_sales_summary`.

The fix was one sentence in the tool description: prefer `show_dashboard` whenever the answer needs two or more
views (comparing groupings, or the person's own work in one place), and which panels "needs my attention" means. All
six near misses (chart, orders list, order form, report, single question) still went to their own tools in run 2, so
the change did not pull other questions into the dashboard. No eval or expected answer was changed between runs.

## Cross-client results

Run on 11 Dec 2026 against production, in a company signed up for this step and seeded with the demo data.

| Intent | claude.ai | ChatGPT |
| --- | --- | --- |
| "How did we do last quarter?" | `show_dashboard`, Q3 2026: KPIs, monthly trend, top products, top customers | `show_dashboard`, Q3 2026: KPIs, monthly trend, top products, top customers |
| "Show me last quarter's sales forecast." | `show_dashboard`: KPIs, trend with 3 dashed estimate months (Oct to Dec), top products | the same panels and the same estimate |

Both clients read "last quarter" as Q3 2026 (today is 11 Dec) and said so, and both offered to rerun it for Q4 to
date. The numbers match across clients (revenue PKR 1,321,350, +3.9% on Q2, 35 orders, 7 customers), and each tool
call is in the audit log as `show_dashboard ok`. The widget looked the same in both and followed each host's dark
theme. One difference: in ChatGPT the model also wrote the numbers out as tables under the widget, while Claude kept
its text short and pointed to the dashboard.

## Screenshots

- [`claude.png`](claude.png): claude.ai, two intents side by side: "How did we do last quarter?" (Q3 2026 review) and
  "Show me last quarter's sales forecast." (the same dashboard widget with dashed estimate bars), both
  `learn-mcp-step-19 · show_dashboard`.
- [`chatgpt.png`](chatgpt.png): ChatGPT, the same two intents, "Opened Show a sales dashboard" on each.

Only the chat area is in the pictures: the sidebars (chat titles, my name) are cut out.

## Reflection

1. Maine seekha ke sales data ko analyze karke quarterly sales forecast aur business performance dashboard kaise banaya aur samjha jata hai.
2. Mushkil sales data ko samajhna aur forecast analyze karna tha, jise dashboard aur reports ki madad se solve kiya.
3. Aage main khud advanced sales analytics, accurate forecasting aur AI-powered dashboards seekhunga.
