# TENANCY.md: how Stockroom keeps companies apart

A decision record for step 07. Stockroom is signing many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve them all, and no company may ever see another's data.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) (three ways to keep data apart), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/) (what can still leak), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/) (a company's life) and the [F7 checklist](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/field-guide-business-data-and-retrieval/#f7-the-multi-tenant-data-checklist).

## 1. The three isolation models

| | Shared tables + RLS (pool) | Schema per company (bridge) | Database per company (silo) |
| --- | --- | --- | --- |
| **How rows are kept apart** | `org_id` on every row and in every key; row-level security forced on every table, company set per transaction | Each company has its own copy of the tables in a named schema; the connection's `search_path` picks it | Each company has its own database (on Neon, ideally its own project with its own compute) |
| **Isolation strength** | Logical. One wrong policy or a role with `BYPASSRLS` exposes everyone, so it needs the role rules and tests of step 06 | Logical. A wrong `search_path` on a pooled connection reads another company's schema | Physical. Another company's rows are not in the database at all |
| **Cost per company** | A few rows. Near zero | A set of empty tables. Low, but the catalog grows with every company | A database and, as its own Neon project, its own compute. Scale-to-zero keeps idle ones cheap, but each has a bill and a connection budget |
| **Migrations** | Run once | Run once per schema; thousands of schemas strain the catalog and slow migrations | Run once per database; needs a script that loops over every tenant database and tracks each one's version |
| **Noisy neighbours** | One company's heavy queries slow everyone on the same compute | Same: one compute | Solved when the database has its own compute (its own Neon project); not solved by a second database on the same compute |
| **Backups and restore** | One backup for all. Restoring one company means copying its rows out of a point-in-time branch | Per schema with `pg_dump`, but point-in-time restore is still for the whole database | Per company: its own point-in-time restore without touching anyone else |
| **Export and delete a company** | `WHERE org_id = …` in every table (easy to forget one; a test must check zero rows remain) | Dump or drop one schema | Dump or drop one database |
| **Compliance and data residency** | All companies in one region | Same as shared | A Neon project can be placed in the region a contract requires |
| **Pooling (Hyperdrive)** | One config for everyone | One config, but `search_path` must be set per transaction like the company | One Hyperdrive config per database |

Neon itself recommends a project per customer for strong isolation, and says schema per tenant is not recommended for SaaS. The book recommends starting every company in shared tables with RLS and moving one out only for a written reason: a contract that needs its data in one place or region, a size that would slow others, or its own backup schedule.

## 2. Decision

- **Shared tier (default): shared tables with row-level security**, exactly as step 06 built it. Every small distributor goes here. It is cheapest, migrations run once, and step 06's forced RLS, connector role without `BYPASSRLS`, data matrix and query check already guard it.
- **Enterprise tier: a dedicated Neon database per enterprise company**, reached through its own Hyperdrive config, for a company that requires it by contract (the large retailer).
- **Not schema per company.** It gives the operational cost of many copies without the physical isolation, and a wrong `search_path` on a pooled connection is the same class of bug as a missing `org_id`.

The dedicated database keeps the **same tables, the same `org_id` columns and the same forced RLS**, and the server still sets the company per transaction there. Only one company's rows live in it, so RLS is defence in depth rather than the main wall, but it means the tools, the tests and the migrations are identical for both tiers.

**Where the dedicated database lives in this bootcamp** (my choice, 7 Dec). On my free Neon plan I will create it as a second database (`stockroom_enterprise`) on the `step-07` branch, with the same on `step-07-dev` for tests. That proves the routing, the separate Hyperdrive config, separate credentials and per-database migrations, at no extra cost. It does **not** give the enterprise company its own compute, region or point-in-time restore: for a real contract it would be its own Neon project, and moving it there changes only its Hyperdrive config, not the code. I will record this limit in the test results.

## 3. One tenant context per request

`index.ts` already turns the verified token into `{ userId, orgId, role }`: the company comes only from the token's `org_id` claim (picked on the company page when the user connects), and the role is read from D1's `member` table on **every** request, so a removed member is refused and a demoted admin loses admin tools on their next call, not when the token expires (closing the 10-minute gap in lesson 18.14).

Step 07 moves this into a `src/tenancy/` module that resolves one **`TenantContext`**:

```ts
{ orgId, userId, role, tier, requestId }   // tier: "shared" | "dedicated"
```

- `tier` (and, for dedicated companies, the Hyperdrive binding name) comes from a **tenant registry**: a `tenant` table in D1 next to Better Auth's `organization` table (`organization_id`, `tier`, `database_binding`). D1 holds sign-in and company data, and the server must know the tier *before* it can choose a database, so the registry cannot live in the database it chooses (Neon calls this the control-plane catalog). No row means `shared`.
- `requestId` is a fresh UUID per request, for logs and, later, the tenant envelope.
- The context is built once in `index.ts` and passed to `createServer`; every handler receives it. **No tool, resource or prompt accepts an `org_id`, a company name or a `user_id` as input**, and a test checks every tool's input schema for such fields.

Helpers every later step reuses:

- `tenantKey(ctx, ...parts)` → `org:<orgId>:<part>:…` for KV keys and cache entries (parts are checked so a `:` cannot forge another company's prefix).
- `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>` for Durable Objects (step 11); a company-wide variant takes only the company.
- `TenantEnvelope = { orgId, userId, requestId }` for queue messages, Workflow params, tasks and events (steps 12 to 15). The handler re-checks the membership and role it carries before acting.

## 4. The tenant router

One function, `tenantDb(env, ctx)`, returns the connection string for the caller's company: `env.HYPERDRIVE` (shared, `learn-mcp-step-07-sales`) or the binding named in the registry (for example `env.HYPERDRIVE_ENTERPRISE`, `learn-mcp-step-07-enterprise`). `forTenant` keeps doing the rest: one transaction, the company set with `set_config('app.tenant_id', $1, true)`, `READ ONLY` for reads. Tools call `read(...)` and `write(...)` as in step 06 and never learn which tier they are on.

A registry row that names a binding the Worker does not have **fails closed** (a clear "company not available" error), never falls back to the shared database.

Both Hyperdrive configs keep **query caching off**, and each dedicated database gets its own `stockroom_app` role and password, so a leaked enterprise credential opens only that database.

Migrations: `npm run db:migrate:all` runs the same numbered migrations on the shared database and every dedicated one (from a git-ignored list of owner URLs), and reports each database's version.

## 5. Every place the server touches company data

| Where | Today (copied from step 06) | Step 07 |
| --- | --- | --- |
| Token → company (`src/index.ts`) | `org_id` claim, role from D1 per request | Builds the `TenantContext` (adds `tier`, `requestId`) |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary` | `forTenant(env.HYPERDRIVE, caller, …, readOnly)` | Same, through the tenant router |
| `create_order` | `forTenant(…, write)`, advisory lock per company | Same, through the router; the lock key already includes the company |
| `list_orders` cursor | `{date, id}` only: a cursor carries no company | Bound to the company: a cursor made for one company is refused for another (lesson 18.12) |
| `list_company_members` | D1 `member` rows `WHERE organizationId = caller.orgId` | Same, from the context |
| New: `list_my_companies` | – | D1 memberships of `ctx.userId`; says to **reconnect** to work in another company. No tool switches the company a token speaks for |
| New: `get_company_settings`, `update_company_settings` (admin) | – | A `company_settings` table in Neon (RLS, routed by tier), cached in KV under `tenantKey(ctx, "settings")`, cache deleted on update |
| New: `invite_member`, `remove_member` (admin) | – | Write Better Auth's own D1 rows (`invitation`, `member`) scoped to `ctx.orgId`, role checked from the context. Better Auth's `/organization/invite-member` and `/remove-member` need a browser session, which an MCP call (an OAuth token) does not have. Removal refuses yourself and the last admin, inside the `DELETE` itself so two admins removing each other cannot both succeed |
| Resources and prompts | None (step 03's notes resources and prompt went in step 05) | None added; any future one gets the context the same way |
| Sign-in pages (`/sign-in`, `/select-company`, `/consent`, new `/accept-invitation`) | The user picks the company once, before consent | `/accept-invitation?id=…` signs the person in (or up) and calls Better Auth's own `/organization/accept-invitation` |
| Logs | `console.error` with the Postgres error code only; no company | One line per tool call: `orgId`, `requestId`, tool, outcome, duration. Never the token, inputs, results or row values |
| KV | None in step 06 | Binding `CACHE` (namespace created at deploy); `org:<orgId>:settings` from `tenantKey`, 5-minute TTL, a value that does not parse counts as a miss |
| Hyperdrive cache | Off | Off on every config |
| Owner scripts (`migrate`, `seed-my-company`, `app-role`, `hyperdrive`) | Owner URL from git-ignored files, company set per transaction | Loop over every tenant database where needed |

## 6. Invitations without email (limit)

The server sends no email. `invite_member` writes a pending `invitation` row (an opaque random ID, the email, the role, expiry in 7 days) and returns a link, `/accept-invitation?id=…`, which the admin sends to the person themselves. On that page the person signs in or creates an account, and Better Auth's own `/organization/accept-invitation` adds them as a member. It checks that the invitation exists, is still pending and unexpired, and that **the signed-in user's email equals the invited address**. A test checks this: someone signed in with another email has the link and is refused (403).

The limit: sign-up here does **not verify** that a person owns the address they type. So whoever has the link *and* signs up with the invited address can join. The link is the real proof, as in an emailed invitation, so admins should send it only to the person, over a channel they trust. For the same reason there is no "list my invitations" page: Better Auth only lists a session's invitations when its email is verified, because otherwise anyone could sign up as `ceo@company.com` and see that person's invitations. When the server sends verification mail (or the company signs in through its own SSO, prompt 6), set `requireEmailVerificationOnInvitation: true` in the organization plugin, and the email check becomes a proof of identity.

## 7. Cross-tenant tests

`test/tenancy/cross-tenant.test.ts` runs with `npm test`. It uses two companies, reached the way production reaches them: claims from a token, then `resolveTenant` (membership and role from D1, tier from the registry), then the tenant router, then the tools. Only the token's signature check is left out; Better Auth does that, and the 401 tests cover it.

- **A** = `demo`, shared tier (shared database, `stockroom_app`).
- **B** = `test-enterprise-company`, dedicated tier (its own database, `stockroom_enterprise_app`). Its database also holds the demo rows the migrations add, so B's database contains another company's rows, and B must still never see them.

Each company has text found only in that company: customer, product and person names and emails, company names, and its own settings (A: SEK / 313131, B: CHF / 424242). Every attempt must fail, and none of the other company's text may appear in any answer:

- **Every tool** (all 12, from an admin, the strongest position), with the other company's customer, product, email and person as arguments, plus `org_id`, `orgId`, `organizationId`, `company`, `tenant_id` and `user_id` fields naming it. Each probe must really run (only `create_order` and `remove_member` are refused, because that customer or person is not in the caller's company). Then the other company's orders, settings and members are checked unchanged, in its own database.
- **Guessed IDs:** a `list_orders` cursor made for the other company is refused, and the other company's order ID used as a position shows only the caller's orders.
- **Resources and prompts:** the server has none; `resources/list`, `resources/templates/list`, `prompts/list`, and reads of guessed `stockroom://` and `notes://` URIs and prompt names return an error or an empty list, never content.
- **KV:** keys come only from `tenantKey(ctx, …)`. Forged parts (`x:org:B`, `../B`, `B:settings`, empty) are refused. A's update leaves B's cached settings alone, and a value planted under B's key never reaches A.
- **A query with its WHERE removed** (`SELECT DISTINCT org_id FROM <table>` for 7 tables): A sees only its own company's rows in the shared database, and B only its own in its database. With no company set, every table shows nothing in either database. A write for the other company is refused by row-level security in both databases.
- **Switching:** tokens for a company the person does not belong to, or one that does not exist, are refused before any tool runs. A person in both companies reaches each one only through a token for it. A dedicated company whose registry entry names a missing binding fails closed, and never falls back to the shared database.
- **Removal and demotion:** a member removed by `remove_member` is refused on their next request. A demoted admin gets 403 from all four admin tools.

## 8. Test results

**7 Dec, tenant context (prompt 3):** `npm test` 67 of 67 passed against a per-run Neon database on `step-07-dev` (51 from step 06, 16 new in `test/tenancy/context.test.ts`). Refused as they should be: a token missing the person or the company; a token for a company the person does not belong to; a removed member's token on the very next request; a demoted admin calling `list_company_members` (403); a `list_orders` cursor made for the demo company used by another company; extra `org_id`, `orgId`, `company` or `tenant_id` arguments (ignored, no other company's rows); `tenantKey` parts that could forge a prefix. No tool's input schema has a company, tenant, organization or user field. The registry refuses a dedicated company with no binding or a badly named one, and a shared company with a binding.

One bug found by these tests: the registry's first `CHECK` let a dedicated company have **no** binding, because SQLite passes a `CHECK` whose result is NULL and `NULL GLOB '…'` is NULL. It now says `IS NOT NULL` explicitly.

**7 Dec, tenant router (prompt 4):** `npm test` 80 of 80 passed (13 new in `test/tenancy/router.test.ts`). Each run now makes two databases on `step-07-dev`: the shared one and a dedicated one with company `test-enterprise-company`, both locked like the real ones. Checked:

- The router sends a shared company to `HYPERDRIVE` and the dedicated company to `HYPERDRIVE_ENTERPRISE`, and the Worker's two bindings differ. It fails closed (503, "not available", nothing read) for a dedicated company whose binding is missing, empty, lowercase, `HYPERDRIVE` itself, `DB`, a secret's name, or inherited from an object's prototype. It never falls back to the shared database.
- In its own database the dedicated company sees exactly its order ENT-1 (PKR 10,000), and `describe_schema` counts 1 order, although the migrations also put the demo company's rows there: row-level security hides them. `create_order` there makes SO-1000 for 15,000.
- The demo company's context sent to the enterprise database by mistake sees nothing of the enterprise company, and the shared database has no trace of it.
- Separate credentials: `stockroom_app` opens the shared database and gets "permission denied for database" on the dedicated one; `stockroom_enterprise_app` the other way round. I checked the same on the real `step-07-dev` databases.

`npm run db:tenants` and `db:tenants:deploy` created `stockroom_enterprise` on `step-07-dev` and `step-07`, applied the 7 migrations and locked CONNECT; `db:migrate:all` reports both databases at `0007_row_level_security.sql` on each branch.

**7 Dec, settings and member tools (prompt 5):** `npm test` 98 of 98 passed (18 new in `test/tenancy/admin-tools.test.ts`; the tool-list test now checks all twelve tools' annotations). New Neon migration `0008_company_settings.sql`, applied by the tests to both per-run databases. Then `npm run db:migrate:all` and `db:migrate:all:deploy` applied it to `neondb` and `stockroom_enterprise` on `step-07-dev` and `step-07` (all four now at 8 migrations). On each, `company_settings` has row-level security enabled and forced with one policy, and the Worker role of that database (`stockroom_app` or `stockroom_enterprise_app`) may SELECT, INSERT and UPDATE it but not DELETE or TRUNCATE it; nobody may TRUNCATE it. No company has a settings row yet. Checked:

- Settings: a company with no row gets the defaults (PKR, July, 100000), then a cached copy from KV under `org:<orgId>:settings`. An admin's update is saved in Neon (with who changed it), deletes the cached copy, and keeps the fields left out. A member reading works, a member updating gets 403. An empty update, `usd` and month 13 are refused and change nothing. One company's cached settings never answer for another. A cache value that does not parse (an injected one) is ignored and refilled from Neon. A dedicated company's settings are saved in its own database, with no row in the shared one.
- The data matrix now covers `company_settings`: company A sees only its own row, writing a row for company B is refused, the settings query passes the query check, and no tool shows B's `JPY` / `777777` settings.
- `list_my_companies` lists only the caller's companies, marks the current one and says to reconnect to switch.
- `invite_member`: a member gets 403; an admin gets a link with an opaque ID and a pending row for their own company, expiring in 7 days; a repeat returns the same link; a different role while one is pending is refused; an existing member is refused. **Accepting through Better Auth:** a person signed in with another email has the link and gets 403; the invited email signs up, accepts (200), joins with the invited role, and the invitation is marked accepted. The page has the same strict headers as the others.
- `remove_member`: a member gets 403; an admin removes a member, whose next request is refused (the tenant context no longer resolves); an admin cannot remove themselves; a person in another company gets the same "not a member" answer as a stranger and stays. Two admins removing each other at the same moment leave exactly one admin.

Flaky runs on the way, not caused by the change: one run timed out the existing "ten questions" test (ten Neon connections in a row, past the 30 s limit; it passed alone, and now has the same 120 s limit as the matrix test). Another run had one failure in `router.test.ts` whose message I did not capture (that file passed 13 of 13 alone). A third run stopped in setup on a network reset (`ECONNRESET`) from Neon. The run reported above is the next full run, unchanged.

**7 Dec, the cross-tenant suite (prompt 7):** `npm test` 113 of 113 passed in 6 files (15 new in `test/tenancy/cross-tenant.test.ts`, section 7), against per-run databases on `step-07-dev`.

Two things made the suite honest:

- **A probe that fails proves nothing.** The first version passed 15 of 15, but 12 of its tool probes had been refused for bad arguments (`limit: 50` where the tools accept at most 20): they never queried anything, so they could not have shown a leak. The suite now fails if any probe other than the two expected refusals returns an error. With the limits fixed, every probe really runs.
- **A planted leak is caught.** I changed `list_my_companies` to list every company the user is *not* in (`userId <> ?` instead of `= ?`) and ran the tool probes: both directions failed, each showing the other company's name. Then I restored the file.

Also changed: the "WHERE removed" check first opened one connection per table and timed out at 30 s, so it now checks all tables in one transaction per database, as one tool call would.
