# Environments

> **Step 20: production only.** This step deploys development (local) and **production**. Its staging section in
> `wrangler.jsonc` keeps placeholder IDs (`staging-not-provisioned-in-step-20`), so `npm run deploy:staging` fails
> on purpose: the account's free plan holds 10 Hyperdrive configs. To make room for step 20's two, step 18's staging
> configs were deleted, and its staging Worker's cron trigger was removed (the free plan allows 5 cron triggers per
> account), so step 18's staging no longer runs. Step 20's production uses the Neon project "FDE Hackathon", branch
> `step-20` (made from `production`, with migration 0017 applied); development uses its branch `development`. The staging rows below describe the setup step 18 runs, kept so this step can
> get its own staging again once older steps' resources are removed (`docs/costs-and-cleanup.md`).

Stockroom's server runs in three environments, set in one `wrangler.jsonc`: the top level is **development**, and
`env.staging` and `env.production` are the two deployed ones. Wrangler does not copy bindings, variables or secrets
from the top level into a named environment, so each one lists all of its own, and `test/environments.test.ts` fails
if any two share a Worker, an address, a database, a cache, a queue or a Workflow, or if one is missing a binding
the code needs.

| | Development | Staging | Production |
| --- | --- | --- | --- |
| Runs | on this computer (`npm run dev`, `npm test`) | Cloudflare | Cloudflare |
| Worker | `learn-mcp-step-20-dev` (never deployed) | `learn-mcp-step-20-staging` | `learn-mcp-step-20` |
| Address | `http://localhost:8787/mcp` | `https://learn-mcp-step-20-staging.alikhan41744.workers.dev/mcp` | `https://learn-mcp-step-20.alikhan41744.workers.dev/mcp` |
| Sign-in database (D1) | local only | `learn-mcp-step-20-staging-auth` | `learn-mcp-step-20-auth` |
| Settings cache (KV) | local only | its own namespace | its own namespace |
| Neon branch (business data) | the development branch in `.env.dev` | `step-18-staging` (not provisioned in step 20) | `step-20` |
| Hyperdrive configs | local addresses from `.env.dev` | `learn-mcp-step-20-staging-sales`, `-staging-enterprise` | `learn-mcp-step-20-sales`, `-enterprise` |
| Queues | local | `learn-mcp-step-20-staging-events`, `-order-imports`, `-order-imports-dlq` | `learn-mcp-step-20-events`, `-order-imports`, `-order-imports-dlq` |
| Workflow | local | `learn-mcp-step-20-staging-sales-report` | `learn-mcp-step-20-sales-report` |
| Durable Objects | local | belong to the staging Worker | belong to the production Worker |
| Secrets | `.dev.vars` (git-ignored) | set on the staging Worker | set on the production Worker |
| Companies in it | whatever you test with | two **test** companies only | the real companies |
| `ENVIRONMENT` in logs | `development` | `staging` | `production` |

**Development cannot reach a real database by accident.** Its D1, KV and Hyperdrive IDs are made-up names starting
with `local-`, so a `wrangler deploy` without `--env` has nothing real to connect to (the environments test checks
this too). Deploy only with `npm run deploy:staging` or `npm run deploy:production`. `npm run deploy` means staging.

## Custom domain: not set up

The step asks for a custom domain. Stockroom has no domain on this Cloudflare account, and buying one is a decision
for the client, so production stays on its `workers.dev` address. With a domain on the account (its DNS on
Cloudflare), the change is small:

1. In `env.production` in `wrangler.jsonc`, add
   `"routes": [{ "pattern": "mcp.stockroom.example", "custom_domain": true }]` (the comment there shows where).
2. Change production's `BETTER_AUTH_URL` to `https://mcp.stockroom.example`: OAuth tokens name the server's address
   as their audience, so the sign-in server and `/mcp` must agree on it.
3. Release as usual (`RELEASE.md`). Cloudflare creates the DNS record and the certificate.
4. Every user reconnects once with the new address in Claude and ChatGPT, because their tokens were issued for the
   old one. Keep `workers_dev` on for a while, so old connections keep working until then.

## Secrets per environment

Each environment has its own `BETTER_AUTH_SECRET` (signs sessions and tokens) and `CONFIRMATION_KEY` (seals
confirmations), generated separately; no value is used in two places. `secrets.required` in `wrangler.jsonc` lists
both, so a deploy fails if either is missing on the Worker. To set or rotate one:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put BETTER_AUTH_SECRET --env staging
```

The same with `--env production`, and for `CONFIRMATION_KEY`. What else a rotation needs (for `BETTER_AUTH_SECRET`,
clearing that environment's `jwks` table) is in `SECURITY.md`, "Secrets and how to rotate each".

Secrets that are not on the Worker, kept in git-ignored files on this computer:

| File | Holds | Used by |
| --- | --- | --- |
| `.dev.vars` | development's two secrets, and the eval sign-in | `npm run dev`, `npm test`, `npm run evals` |
| `.env.migrate.staging` | the owner address of Neon branch `step-18-staging` | `npm run db:migrate:all:staging`, `db:hyperdrive:staging`, `staging:setup` |
| `.env.migrate.deploy` | the owner address of Neon branch `step-18` (production) | `npm run db:migrate:all:deploy`, `db:hyperdrive` |
| `.env.staging-users` | the two staging test users' generated passwords | `npm run staging:isolation`, `evals:staging` |
| `.env.ai` | the Workers AI token, for `npm run evals:free` and `evals:staging` | the evals |

`scripts/hyperdrive.mjs` reads the owner address from the environment's own file, whatever else is loaded, and
`scripts/staging-setup.mjs` refuses to run if `.env.migrate.staging` points at production's Neon host, so a staging
command cannot be aimed at production by a wrong flag.

## No tenant data or settings are shared between environments

- **Sign-in and companies.** Each environment has its own D1: its own users, companies, members, roles, tenant
  registry and OAuth clients and tokens. A staging token is refused by production's `/mcp` (HTTP 401), and the
  live suite checks that on every release.
- **Business data, settings and playbooks** are in Neon, and each environment has its own branch. Company settings
  are cached in each environment's own KV namespace.
- **Per-user state and background work.** Durable Objects belong to their Worker, so staging's drafts and rate
  limits are not production's. Each environment has its own queues and Workflow, so a message or report run never
  crosses over.
- **Staging holds test companies only.** The staging branch was made from step 17's branch, so it first held copies
  of the real companies' rows. `npm run staging:setup` created two test users on staging (`Staging Shared's company`
  on the shared tier, `Staging Enterprise's company` on the dedicated tier), deleted every row of any other company
  from both staging databases (545 rows in `neondb`, 496 in `stockroom_enterprise`), and seeded the test companies
  from the demo data, with "ENT " before each enterprise customer's name so a leak is easy to see. Neon still keeps
  the branch's history for its restore window; for a client with real customers, make staging from an empty branch
  and run the migrations instead.
- **Production's sign-in data** was copied from step 17's D1 (users, accounts, companies, members and the tenant
  registry; no sessions or tokens), so the same people sign in with the same companies.

The live proof: `npm run staging:isolation` signs in both staging test users through OAuth and checks 14 things
against the deployed staging Worker (each sees only its own company, orders, sales, customers and settings; a write
by one is invisible to the other; a company ID passed as an argument is refused; a staging token opens nothing on
production). CI runs it after every staging deploy, before the production approval.

## CI/CD: what you set up in GitHub (once)

`.github/workflows/step-18-ci.yml` tests every push. Its deploy jobs run only after you add these in your fork,
**Settings → Secrets and variables → Actions → New repository secret** (Claude does not create them):

| Secret | Value | Needed for |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | a Cloudflare API token from the **Edit Cloudflare Workers** template, with **D1: Edit** added, for this account only | both deploys |
| `CLOUDFLARE_ACCOUNT_ID` | the Workers account's ID (Workers & Pages overview, right column) | both deploys |
| `STAGING_SHARED_EMAIL`, `STAGING_SHARED_PASSWORD`, `STAGING_ENTERPRISE_EMAIL`, `STAGING_ENTERPRISE_PASSWORD` | the four values in `.env.staging-users` | the staging gate |
| `ANTHROPIC_API_KEY` | a Claude API key with credits (optional) | the eval with Claude |
| `WORKERS_AI_API_TOKEN`, `WORKERS_AI_ACCOUNT_ID` | the two values in `.env.ai` (used when there is no `ANTHROPIC_API_KEY`) | the eval with Workers AI |
| `STAGING_MIGRATION_DATABASE_URL` (optional) | the value in `.env.migrate.staging` | Neon migrations on staging |
| `PRODUCTION_MIGRATION_DATABASE_URL` (optional) | the value in `.env.migrate.deploy`; leave it out to run production migrations by hand | Neon migrations on production |

Then **Settings → Environments → New environment** `production`, tick **Required reviewers** and add yourself. The
production job then waits for your approval on every release. (Create `staging` too if you like; it needs no rule.)

## Commands

| What | Command |
| --- | --- |
| Run locally | `npm run dev` |
| Deploy staging / production | `npm run deploy:staging` / `npm run deploy:production` |
| D1 migrations | `npm run db:migrate:staging` / `npm run db:migrate:remote` |
| Neon migrations, every tenant database | `npm run db:migrate:all:staging` / `npm run db:migrate:all:deploy` |
| Hyperdrive configs (once) | `npm run db:hyperdrive:staging` / `npm run db:hyperdrive` |
| Staging test companies (once, safe to repeat) | `npm run staging:setup` |
| The staging gate | `npm run staging:isolation`, then `npm run evals:staging` |
| Gradual release and rollback (production) | `npm run release:upload`, `release:deploy`, `release:status`, `release:rollback` (`RELEASE.md`) |
