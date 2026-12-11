# Environments

> **Deployed on 11 Dec 2026.** Stockroom Inventory runs on a **new Cloudflare account** of its own (staging and
> production), with a **new Neon project** (`stockroom-inventory`) whose branches are `production` and `staging`.
> None of its resources is shared with steps 1 to 20; development and the tests use the step 20 Neon project's
> development branch through `.env.dev` and `.env.migrate`. The IDs in `wrangler.jsonc` are the real ones (none of
> them is a secret). Staging exists in this step because the capstone's Production requirement asks for staging
> and production.

Stockroom Inventory runs in three environments, set in one `wrangler.jsonc`: the top level is **development**, and
`env.staging` and `env.production` are the two deployed ones. Wrangler does not copy bindings, variables or secrets
from the top level into a named environment, so each one lists all of its own, and `test/environments.test.ts` fails
if any two share a Worker, an address, a D1 database, a KV namespace or a Hyperdrive config, or if an environment
does not name itself.

| | Development | Staging | Production |
| --- | --- | --- | --- |
| Runs | on this computer (`npm run dev`, `npm test`) | Cloudflare | Cloudflare |
| Worker | `learn-mcp-step-21-dev` (never deployed) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Address | `http://localhost:8787/mcp` | `https://learn-mcp-step-21-staging.tik314012.workers.dev/mcp` | `https://learn-mcp-step-21.tik314012.workers.dev/mcp` |
| Sign-in database (D1) | local only | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Settings cache (KV) | local only | `learn-mcp-step-21-staging-cache` | `learn-mcp-step-21-cache` |
| Neon branch (business data) | `development`, through `.env.dev` | `staging` | `production` |
| Hyperdrive config (one, binding `HYPERDRIVE`) | the local address in `.env.dev` | `learn-mcp-step-21-staging-inventory` | `learn-mcp-step-21-inventory` |
| Durable Objects (`UserState`, `CompanyUsage`) | local | belong to the staging Worker | belong to the production Worker |
| Stripe (test mode) | optional, in `.dev.vars` | not set up: upgrade links answer "Payments are not set up" | set up: two test-mode prices and a webhook to `/stripe/webhook` (`npm run stripe:setup`) |
| Secrets | `.dev.vars` (git-ignored) | set on the staging Worker | set on the production Worker |
| Companies in it | whatever you test with | two **test** companies only | the real companies |
| `ENVIRONMENT` in logs | `development` | `staging` | `production` |

There are no queues, Workflows, cron triggers or Workers AI binding: the capstone left that background work out.

**Development cannot reach a real database by accident.** Its D1, KV and Hyperdrive IDs are made-up names starting
with `local-`, so a `wrangler deploy` without `--env` has nothing real to connect to (the environments test checks
this too). Deploy only with `npm run deploy:staging` or `npm run deploy:production`. `npm run deploy` means staging.

## First deploy: provisioning each environment

Done for staging and production on 11 Dec 2026; kept here so the account can be rebuilt. Run these once per
environment, staging first, after `npx wrangler login` on the new Cloudflare account. Each step prints an ID or
changes a placeholder; nothing here is a secret except where a file is named.

1. **workers.dev subdomain.** Open Workers & Pages in the dashboard once: that creates the account's subdomain
   (here `tik314012`, which can take a minute to become active). Put it in both `BETTER_AUTH_URL` values in
   `wrangler.jsonc`.
2. **D1:** `npx wrangler d1 create learn-mcp-step-21-staging-auth` (production: `learn-mcp-step-21-auth`); put the
   printed ID in that environment's `database_id`.
3. **KV:** `npx wrangler kv namespace create learn-mcp-step-21-staging-cache` (production: `learn-mcp-step-21-cache`);
   put the printed ID in that environment's `kv_namespaces`.
4. **Neon:** put the owner address of branch `staging` in `.env.migrate.staging` (production: branch `production` in
   `.env.migrate.deploy`), then `npm run db:migrate:all:staging` (production: `npm run db:migrate:all:deploy`), then
   `npm run db:tenants:staging` (production: `npm run db:tenants:deploy`) so only `stockroom_app` may connect.
   The migrations create that role, so `db:tenants` fails if it runs first.
5. **Hyperdrive:** `npm run db:hyperdrive:staging` (production: `npm run db:hyperdrive`) creates the config with a
   new password for `stockroom_app` and prints its ID for `wrangler.jsonc`. Query caching is off.
6. **D1 migrations:** `npm run db:migrate:staging` (production: `npm run db:migrate:remote`).
7. **Secrets:** `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`, as below. A Worker that has never been deployed
   cannot hold secrets yet, and the deploy refuses to run without them, so the first deploy passes them with
   `wrangler deploy --env <env> --secrets-file <file>` (a temporary file of fresh random values, deleted
   straight after). Check with `npx wrangler secret list --env <env>`.
8. **Deploy:** `npm run deploy:staging`, then `npm run staging:setup` for the two test companies. For production:
   `npm run deploy:production`, then `npm run stripe:setup` (it writes the price IDs and sets the two Stripe
   secrets), then `npm run deploy:production` again for the new price IDs.

## Custom domain: not set up

Stockroom has no domain on the new Cloudflare account, and buying one is a decision for the client, so production
will stay on its `workers.dev` address. With a domain on the account (its DNS on Cloudflare), the change is small:

1. In `env.production` in `wrangler.jsonc`, add
   `"routes": [{ "pattern": "mcp.stockroom.example", "custom_domain": true }]`.
2. Change production's `BETTER_AUTH_URL` to `https://mcp.stockroom.example`: OAuth tokens name the server's address
   as their audience, so the sign-in server and `/mcp` must agree on it. Run `npm run stripe:setup -- --recreate-webhook`
   too, so Stripe calls the new address.
3. Release as usual (`RELEASE.md`). Cloudflare creates the DNS record and the certificate.
4. Every user reconnects once with the new address in Claude and ChatGPT, because their tokens were issued for the
   old one. Keep `workers_dev` on for a while, so old connections keep working until then.

## Secrets per environment

Each environment has its own `BETTER_AUTH_SECRET` (signs sessions and tokens) and `CONFIRMATION_KEY` (seals
confirmations and upgrade links), generated separately; no value is used in two places. `secrets.required` in
`wrangler.jsonc` lists both, so a deploy fails if either is missing on the Worker. To set or rotate one:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put BETTER_AUTH_SECRET --env staging
```

The same with `--env production`, and for `CONFIRMATION_KEY`. Production also has `STRIPE_SECRET_KEY` and
`STRIPE_WEBHOOK_SECRET`, set by `npm run stripe:setup`. What else a rotation needs is in `SECURITY.md`, "Secrets and
how to rotate each".

Secrets that are not on a Worker, kept in git-ignored files on this computer:

| File | Holds | Used by |
| --- | --- | --- |
| `.dev.vars` | development's two secrets, the eval sign-in, optional Stripe test keys | `npm run dev`, `npm test`, `npm run evals` |
| `.env.dev` | `stockroom_app`'s address on branch `development` (written by `npm run db:app-role`) | `npm run dev`, `npm test` |
| `.env.migrate` | the owner address of branch `development` | `npm run db:migrate`, `db:app-role`, `db:seed` |
| `.env.migrate.staging` | the owner address of branch `staging` | `npm run db:migrate:all:staging`, `db:hyperdrive:staging`, `staging:setup` |
| `.env.migrate.deploy` | the owner address of branch `production` | `npm run db:migrate:all:deploy`, `db:hyperdrive`, `db:seed:deploy` |
| `.env.staging-users` | the two staging test users' generated passwords | `npm run staging:isolation`, `evals:staging` |
| `.env.ai` | the Workers AI token, for `npm run evals:free` and `evals:staging` | the evals (on this computer; the Worker uses no AI) |
| `.env.stripe` | the Stripe **test-mode** secret key | `npm run stripe:setup` |

`scripts/hyperdrive.mjs` reads the owner address from the environment's own file, whatever else is loaded, and
`scripts/staging-setup.mjs` refuses to run if `.env.migrate.staging` points at the same Neon host as
`.env.migrate.deploy`, so a staging command cannot be aimed at production by a wrong flag.

## No tenant data or settings are shared between environments

- **Sign-in and companies.** Each environment has its own D1: its own users, companies, members, roles, tenant
  registry and OAuth clients and tokens. A staging token is refused by production's `/mcp` (HTTP 401), and the
  live suite checks that before every release.
- **Business data, settings and plans** are in Neon, and each environment has its own branch. Company settings
  are cached in each environment's own KV namespace.
- **Per-user and per-company state.** Durable Objects belong to their Worker, so staging's rate limits, spent
  confirmations and usage counters are not production's.
- **Staging holds test companies only.** Its branch starts empty, with the migrations applied. `npm run
  staging:setup` creates two test users on the staging Worker (each sign-up makes the user's own company, "Staging
  Company A" and "Staging Company B") and seeds A with the demo inventory and B with a second set whose every name is
  unmistakable, so a leak is easy to see. Safe to run again.
- **Production** starts with no companies: people sign up, and `npm run db:seed:deploy -- --org <organizationId>`
  gives one company the demo inventory if wanted.

The live proof: `npm run staging:isolation` signs in both staging test users through OAuth and checks, against the
deployed staging Worker, that each sees only its own company, stock, suppliers, purchase orders and settings; that a
purchase order or a settings change by A is invisible to B; that a company ID passed as an argument is refused; and
that a staging token opens nothing on production. I run it before every production release (`RELEASE.md`).

## CI: what runs in GitHub

`.github/workflows/step-21-ci.yml` (at the repo root) runs on every push or pull request that touches this folder:
the architecture check (and proof that it can fail), the typecheck, the widget build, the cross-tenant suite
(`test/tenancy/`) and every other test, on a throwaway Postgres container. It needs **no GitHub secrets** and
**deploys nothing**: the tests sign their own fake Stripe events and never call Stripe or Cloudflare. Staging and
production are deployed by hand from this computer, after CI is green (`RELEASE.md`).

## Commands

| What | Command |
| --- | --- |
| Run locally | `npm run dev` |
| Deploy staging / production | `npm run deploy:staging` / `npm run deploy:production` |
| D1 migrations | `npm run db:migrate:staging` / `npm run db:migrate:remote` |
| Neon migrations, every tenant database | `npm run db:migrate:all:staging` / `npm run db:migrate:all:deploy` |
| Hyperdrive config (once, or to rotate the password) | `npm run db:hyperdrive:staging` / `npm run db:hyperdrive` |
| Staging test companies (once, safe to repeat) | `npm run staging:setup` |
| Stripe test mode on production (once) | `npm run stripe:setup` |
| The staging gate | `npm run staging:isolation`, then `npm run evals:staging` |
| Gradual release and rollback (production) | `npm run release:upload`, `release:deploy`, `release:status`, `release:rollback` (`RELEASE.md`) |
