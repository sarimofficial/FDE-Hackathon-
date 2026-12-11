# Architecture

The Stockroom sales server (`learn-mcp-step-20`): one Cloudflare Worker that serves `/mcp`, its widgets, its queue consumers, its Workflow and its Durable Objects. This file lists the boundaries every change must stay inside. Coding agents write most of the changes, and nobody reads every line, so the rules that a search can check are checked by [`scripts/check-architecture.sh`](scripts/check-architecture.sh) in CI on every push, and a change that crosses one fails the build.

## The shape of the server

```
request ──► src/index.ts ──► token check (src/token-claims.ts, src/scopes.ts)
                │
                ├─► src/tenancy/context.ts   who is calling: company, user, role, tier (from the verified token, re-checked in D1)
                ├─► src/tenancy/router.ts    which database: picks the Hyperdrive binding for the company's tier
                ▼
           src/server.ts, src/widgets.ts     tools, resources, prompts, widgets (no SQL driver, no secrets)
                │
                ├─► domain modules            orders.ts, sales.ts, policies.ts, playbook.ts, settings.ts, skills.ts,
                │                              tasks.ts, imports/, reports/, events/, audit.ts (SQL text, typed rows)
                ├─► src/tenant.ts             forTenant(): the one place that opens a connection and a transaction
                │                              and sets the company with set_config, so row-level security applies
                ├─► src/tenancy/names.ts      every KV key and Durable Object name: org:<orgId>[:user:<userId>]
                └─► src/confirm.ts            sealed confirmations for destructive tools
background: queue() and the Workflow in src/index.ts re-check the tenant envelope, then use the same forTenant()
```

- **Where the company comes from.** Only the verified token, resolved once per request in `src/tenancy/context.ts`. No tool, resource or prompt takes a company or user ID.
- **Data.** Business rows live in Neon with forced row-level security. A tool never knows its company's tier: the router picks the database, and `forTenant()` sets the company.
- **Secrets.** `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY` are Worker secrets; the database password lives in Hyperdrive. Only the migration scripts in `scripts/` hold an owner connection string, from a git-ignored file.

## The rules

I chose these four from what the code already did, and the check enforces each one. `src/` and `widgets/` are searched; `scripts/` and `test/` are not (scripts run as the owner on purpose, and tests plant bugs on purpose).

| # | Rule | Allowed only in | Why |
| --- | --- | --- | --- |
| 1 | Only the tenant module imports the database driver as code, opens a transaction (`BEGIN`, `COMMIT`, `ROLLBACK`) or calls `set_config`. Tools, resources, widgets and domain modules may import the driver's **types** only. | `src/tenant.ts` | A second place that opens a connection could forget `set_config`, and its queries would run with no company set. One door means one place to get it right. |
| 2 | KV keys and Durable Object names start with the company (`org:<orgId>...`) and are built only by the tenant helpers; `idFromName` / `getByName` take only `tenantObjectName(...)` or `companyObjectName(...)`. | `src/tenancy/names.ts` | A key built by hand can leave out the company, and then two companies share one cache entry or one Durable Object. |
| 3 | The secrets are read only where they are used: the sign-in secret and the confirmation key in the Worker entry and the auth setup; the Hyperdrive bindings (which hold the database password) in the router. | `src/index.ts`, `src/auth.ts`; `src/tenancy/router.ts` | The fewer files that touch a secret, the fewer places can log it, return it or send it to a model. |
| 4 | No tool input schema has an `orgId`, `userId`, `org_id`, `user_id` or `tenantId` field. Every file that registers a tool is checked. | nowhere | The company comes from the token. An argument naming a company is how one company asks for another's data (step 16 also makes every input schema strict, so an extra field is refused). |

What the check cannot see is listed at the top of the script. The behaviour those rules protect is also proved by tests: `test/tenancy/` (the cross-tenant suite) and `test/data-matrix.test.ts` (the query check, which reruns every fixed query with row-level security bypassed and fails if the answer changes).

## Changing a rule

`ARCHITECTURE.md` and `scripts/check-architecture.sh` are mine. An agent may propose a change to a rule, but a rule and the code it governs never change in the same commit: first the rule (and the check) in one commit that I review, then the code in another. If the check fails on code I have not changed, I stop and decide whether the rule or the code is wrong before touching either.
