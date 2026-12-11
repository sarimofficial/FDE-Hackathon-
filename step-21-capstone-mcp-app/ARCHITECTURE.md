# Architecture

Stockroom Inventory (`learn-mcp-step-21`): one Cloudflare Worker that serves `/mcp`, its five screens (widgets), the sign-in pages, Stripe's webhook and two Durable Objects. This file lists the boundaries every change must stay inside. Coding agents write most of the changes, and nobody reads every line, so the rules that a search can check are checked by [`scripts/check-architecture.sh`](scripts/check-architecture.sh) in CI on every push, and a change that crosses one fails the build.

## The shape of the server

```
request ──► src/index.ts ──► token check (requireMcpAuth, src/token-claims.ts, src/scopes.ts)
                │
                ├─► src/tenancy/context.ts   who is calling: company, user, role, tier (from the verified token, re-checked in D1)
                ├─► src/tenancy/router.ts    which database: the Hyperdrive binding for the company's tier (HYPERDRIVE for everyone today)
                ▼
           src/server.ts, src/widgets.ts     24 tools and 5 screens (no SQL driver, no secrets). One wrapper around every tool:
                │                              strict input, scopes, rate limit, plan check, audit row, log line, data notice
                ├─► domain modules            inventory.ts (stock, suppliers, purchase orders, dashboard), settings.ts, audit.ts,
                │                              billing/store.ts (fixed SQL text, typed rows); members.ts (invitations and members in D1)
                ├─► src/tenant.ts             forTenant(): the one place that opens a connection and a transaction
                │                              and sets the company with set_config, so row-level security applies
                ├─► src/tenancy/names.ts      every KV key and Durable Object name: org:<orgId>[:user:<userId>]
                ├─► src/confirm.ts            sealed confirmations for approve_purchase_order, cancel_purchase_order, remove_member
                └─► Durable Objects           UserState (per person: rate limits, spent confirmations; src/user-state.ts)
                                               CompanyUsage (per company: this month's units; src/billing/usage.ts)
outside /mcp: /api/auth/* (Better Auth, src/auth.ts), /stripe/webhook and /billing/checkout (src/billing/routes.ts), pages (src/pages.ts)
```

- **Where the company comes from.** Only the verified token, resolved once per request in `src/tenancy/context.ts`. No tool or widget takes a company or user ID. Stripe's webhook has no token: it finds the company from the server's own record of the payment (`companyForStripe()` in `src/tenant.ts`).
- **Data.** Business rows live in Neon with forced row-level security. A tool never knows its company's tier: the router picks the database, and `forTenant()` sets the company. Every company is on the shared tier; the router and `scripts/tenant-databases.mjs` still handle a dedicated database, but the capstone has none.
- **Secrets.** `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` are Worker secrets (the confirmation key also seals the upgrade links); the database password lives in Hyperdrive. The two Stripe secrets are read only in `src/index.ts`, but the check does not search for them. Only the scripts in `scripts/` hold an owner connection string, from a git-ignored file.

## The rules

I chose these four from what the code already did, and the check enforces each one. `src/` and `widgets/` are searched; `scripts/` and `test/` are not (scripts run as the owner on purpose, and tests plant bugs on purpose).

| # | Rule | Allowed only in | Why |
| --- | --- | --- | --- |
| 1 | Only the tenant module imports the database driver as code, opens a transaction (`BEGIN`, `COMMIT`, `ROLLBACK`) or calls `set_config`. Tools, resources, widgets and domain modules may import the driver's **types** only. | `src/tenant.ts` | A second place that opens a connection could forget `set_config`, and its queries would run with no company set. One door means one place to get it right. |
| 2 | KV keys and Durable Object names start with the company (`org:<orgId>...`) and are built only by the tenant helpers; `idFromName` / `getByName` take only `tenantObjectName(...)` or `companyObjectName(...)`. | `src/tenancy/names.ts` | A key built by hand can leave out the company, and then two companies share one cache entry, one rate limit or one usage counter. |
| 3 | The secrets are read only where they are used: the sign-in secret and the confirmation key in the Worker entry and the auth setup; the Hyperdrive bindings (which hold the database password) in the router. | `src/index.ts`, `src/auth.ts`; `src/tenancy/router.ts` | The fewer files that touch a secret, the fewer places can log it, return it or send it to a model. |
| 4 | No tool input schema has an `orgId`, `userId`, `org_id`, `user_id` or `tenantId` field. Every file that registers a tool is checked. | nowhere | The company comes from the token. An argument naming a company is how one company asks for another's data (every input schema is also strict, so an extra field is refused). |

What the check cannot see is listed at the top of the script. The behaviour those rules protect is also proved by tests: `test/tenancy/` (the cross-tenant suite, its own step in CI) and `test/data-matrix.test.ts` (the query check, which reruns every fixed query with row-level security bypassed and fails if the answer changes). CI also proves the check can fail: it adds a driver import to `src/server.ts` and expects rule 1 to break.

## Changing a rule

`ARCHITECTURE.md` and `scripts/check-architecture.sh` are mine. An agent may propose a change to a rule, but a rule and the code it governs never change in the same commit: first the rule (and the check) in one commit that I review, then the code in another. If the check fails on code I have not changed, I stop and decide whether the rule or the code is wrong before touching either.
