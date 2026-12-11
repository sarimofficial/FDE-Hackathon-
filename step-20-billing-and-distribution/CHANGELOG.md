# Changelog

Every production release of the Stockroom sales server (`learn-mcp-step-20` from step 20; `learn-mcp-step-19` in step 19; `learn-mcp-step-18` before). Versions follow semantic versioning:
a **major** version breaks something a client relies on (a tool removed or renamed, an argument made required), a
**minor** version adds something (a tool, a widget, an optional argument), and a **patch** fixes something without
changing what clients see. The version is in `package.json` and the server's name and version in `src/server.ts`, and
each Worker version uploaded for a release carries the same tag (`--tag v1.0.1`). How to release: `RELEASE.md`.

## 1.2.0, 11 Dec 2026 (step 20)

- **Plans and usage limits.** Free (200 units a month), Pro ($19, 3,000) and Team ($49, 15,000), stored per company
  in Neon (migration `0017_billing.sql`). Every tool call costs one unit, counted per company per month in a
  `CompanyUsage` Durable Object, checked before the tool runs; bulk imports and reports cost more and need a paid plan.
- **New tool `get_my_plan`** (read-only, free) with the **My plan widget**: plan, usage meter, reset date and upgrade
  buttons that open the checkout link outside the chat.
- **New tool `upgrade_plan`** (owners and admins, free): a URL-mode elicitation to Stripe Checkout (test mode), or a
  plain link for clients without it. The plan changes only when Stripe's webhook confirms the payment.
- **Cost confirmation**: an action that uses 5% or more of the month's units (a year-long report) is confirmed first.
- **Stripe webhook** at `/stripe/webhook`: signature checked, company found from the server's own record, duplicate
  and older events ignored. A cancellation stops queued imports and reports at their next check.
- **Pages** `/privacy`, `/terms`, `/billing/done`, `/billing/cancelled`. `UPGRADE_LINKS=off` hides upgrade links for
  a ChatGPT directory listing.

## 1.1.0, 11 Dec 2026 (step 19)

- **New tool `show_dashboard`** (read-only) and the **Dashboard widget**: the model composes one screen from approved
  panels (headline numbers with the change against the period before, a monthly trend with an optional straight-line
  estimate, rankings by product, customer, category or city, latest orders, quiet customers, and the person's own
  draft, import and report), and the server fills each from the company's data (`DASHBOARD.md`). 30 tools, 5 widgets.
- **Widget library** `widgets/shared/components.tsx` (KpiCard, ColumnChart, BarList, DataTable, NumbersTable); the
  sales chart now uses it. No change to what `get_sales_summary` returns.
- **Skill:** `monthly-sales-review` builds its review from one dashboard instead of three charts.
- **Descriptions:** `get_sales_summary` points overview questions to `show_dashboard`. Additive only, so a minor version.
  After the first eval run (16/20), `show_dashboard`'s description also says to prefer it when an answer needs two or
  more views, and which panels "what needs my attention" means (Worker version `2523b586`; eval 20/20).
- Production only: no staging environment in this step (`ENVIRONMENTS.md`).

## 1.0.1, 11 Dec 2026

- **Practice release.** No change to tools or data: the version number only, released with a gradual rollout
  (10%, then 100%) and then rolled back on purpose to practise the rollback (`RELEASE.md`, "Practice run").

## 1.0.0, 11 Dec 2026

- **First production release**, from step 17's server: 29 tools, 4 widgets, the shared monthly-sales-review skill and per-company playbooks, the Durable Objects, queues,
  Workflow and events, on staging and production environments that share nothing.
- **Environments.** `wrangler.jsonc` has development (local only), `staging` and `production`, each with its own
  Worker, D1, KV, queues, Workflow, Hyperdrive configs, Neon branch and secrets (`ENVIRONMENTS.md`).
- **Logs** carry `environment` and `versionId` on every tool call, so a log line names the release that wrote it.
- **CI/CD.** Tests on every push; a push to main deploys to staging, runs the live cross-tenant suite and the eval
  against staging, then waits for approval before production (`.github/workflows/step-18-ci.yml`).
