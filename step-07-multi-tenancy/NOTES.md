# Step 07: Multi-tenant architecture, my notes

**Live MCP URL:** https://learn-mcp-step-07.mrsarimofficial.workers.dev/mcp

The step 06 server, copied as `learn-mcp-step-07` with its own D1 sign-in database (`learn-mcp-step-07-auth`) and its own Neon branches (`step-07` production, `step-07-dev` for tests), now serves many companies on two tiers:
- **Shared tier:** shared tables in `neondb` with forced row-level security.
- **Dedicated (enterprise) tier:** a company's own database, `stockroom_enterprise`, reached with its own role and its own Hyperdrive config.

Every request resolves one tenant context from the verified token, and no tool takes a company or user ID. The design, the decision and every test result are in [TENANCY.md](TENANCY.md); this file is the summary and the live evidence.

## What was built

| Piece | Where |
| --- | --- |
| Tenant context `{orgId, userId, role, tier, databaseBinding, requestId}`, resolved once per request; membership and role re-checked in D1 on every request | `src/tenancy/` |
| Tenant registry: D1 table `tenant`. No row means shared tier; `dedicated` must name a `HYPERDRIVE_*` binding (a `CHECK` enforces it) | `migrations/` |
| Tenant router | Shared companies go to `HYPERDRIVE` (`learn-mcp-step-07-sales`, `7b34d830…`). Dedicated companies go to `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-07-enterprise`, `1fc88bb2…`). Query caching is off on both. A missing or bad binding fails closed with 503 and never falls back to the shared database |
| Separate credentials | `stockroom_app` can open only `neondb`; `stockroom_enterprise_app` can open only `stockroom_enterprise`. Each gets "permission denied for database" on the other |
| Per-company settings | Migration `0008_company_settings.sql`: currency, fiscal year start, large-order threshold. RLS is forced, and the Worker roles have no DELETE or TRUNCATE. Settings are cached in KV (`CACHE`) under `org:<orgId>:settings` for 300 s, and an update deletes the cached copy |
| New tools (12 in all) | `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin, returns a link), `remove_member` (admin; can't remove yourself or the last admin) |
| Invitation page | `/accept-invitation?id=…` lets you sign in or sign up, then accept or decline. Accepting uses Better Auth's own endpoint, which checks the ID, pending status, expiry and that the signed-in email matches. No email is sent, so the link is the proof (TENANCY.md section 6) |
| Migrations across tenants | `npm run db:migrate:all` / `db:migrate:all:deploy` run every Neon migration on `neondb` and `stockroom_enterprise`. All four databases (dev and prod) are at `0008` |

## Tests

`npm test`: **113 of 113 passed** in 6 files (7 Dec), against per-run databases on `step-07-dev`, one shared and one dedicated. That covers 16 tenant-context tests, 13 router tests, 18 admin-tool tests and 15 cross-tenant tests, on top of step 06's tests.

The cross-tenant suite (`test/tenancy/cross-tenant.test.ts`) uses company A on the shared tier and company B on the dedicated tier. It checks these, both ways:
- every tool called with forged company or user arguments
- guessed cursors
- resources and prompts
- KV keys
- a query with its `WHERE` removed
- no tenant set
- an RLS write refusal
- switching company
- a broken registry, which fails closed
- removal and demotion

Two lessons from it:
- **My first version was hollow.** 12 of its probes failed validation (`limit: 50` where the maximum is 20), so they never queried anything. The suite now fails if any probe other than the two expected refusals errors.
- **A planted leak was caught.** I changed `list_my_companies` to `userId <> ?`, and both directions failed, showing the other company's name. Then I restored it.

The test-run details, including the flaky Neon runs, are in TENANCY.md section 8.

## Live deploy

- Version `996d1e20-138a-490a-9516-8f8ffd0b0df7`, deployed 7 Dec.
- Migration 0008 is applied on `step-07` (`neondb` and `stockroom_enterprise`).
- KV namespace `learn-mcp-step-07-cache`.
- `BETTER_AUTH_SECRET` is set as a secret.

## Live companies (8 Dec)

| Company | Tier, database | People | Orders |
| --- | --- | --- | --- |
| sarim's company | shared, `neondb` | my main account (admin), my second account devtrainee (member, joined through an invitation) | 141 (demo data copied with `seed-my-company.mjs`) |
| Sarim Enterprise | dedicated, `stockroom_enterprise` through `HYPERDRIVE_ENTERPRISE` | devtrainee (admin) | 141 (the same demo data, copied into the dedicated database) |

So one person, devtrainee, belongs to two companies on two different tiers, and picks the company when connecting.

How Sarim Enterprise was set up:
1. devtrainee signed up, which created a personal company.
2. I renamed it in D1 and added it to the tenant registry as `dedicated`.
3. I seeded its orders into `stockroom_enterprise` only.
4. `where-is` (order counts per company in each database) showed sarim's company with 141 orders in `neondb` only, and Sarim Enterprise with 141 in `stockroom_enterprise` only.

## Evidence in Claude and ChatGPT

All live tests ran on 8 Dec in claude.ai (Sonnet 5.5) and ChatGPT, with the `learn-mcp-step-07` custom connector and plugin (OAuth, CIMD clients). For tests 4 to 10, Claude typed the prompts for me in the app's browser pane. I picked the company and approved access and tool use myself.

| # | Client, account, company | Asked | Result |
| --- | --- | --- | --- |
| 1 | Claude, main account, sarim's company (admin) | company, settings, 5 newest orders | Only sarim's company, default settings (PKR, July, 100,000), SO-1140 to SO-1136 (`claude-shared-company.jpg`) |
| 2 | Claude, main account | `invite_member` for devtrainee as member | Returned an `/accept-invitation` link. Opened while signed in as the main account, the page refused: "You are not the recipient of the invitation" |
| 3 | Browser, devtrainee | accepted the invitation | devtrainee joined sarim's company as **member**; the invitation shows `accepted` in D1 |
| 4 | Claude, devtrainee, sarim's company | which companies, which one, my role | Both companies listed; this connection is sarim's company; role **member** |
| 5 | Claude, devtrainee, sarim's company | 5 newest orders | SO-1140 to SO-1136 |
| 6 | Claude, devtrainee, sarim's company | change currency to USD | Claude declined on its own first. When asked to call the tool anyway, the **server** refused: `Forbidden (403): only company admins can change company settings. Your role in this company is member.` Neon: still no settings row for sarim's company (PKR default) |
| 7 | Claude, devtrainee, Sarim Enterprise (after reconnecting) | company, role, 5 newest orders | Sarim Enterprise, role **admin**, SO-1140 to SO-1136 |
| 8 | Claude, devtrainee, Sarim Enterprise | set currency to USD | Saved: USD, changed 13:24 UTC. Neon: the **only** `company_settings` row is in `stockroom_enterprise`, for Sarim Enterprise, `updated_by` devtrainee; `neondb` has none |
| 9 | ChatGPT, devtrainee, Sarim Enterprise | company, role, settings, 5 newest orders | Sarim Enterprise, Admin (sarim's company shown as "Member, not connected"), settings **USD**, July, 100,000, SO-1140 to SO-1136 |
| 10 | ChatGPT, devtrainee, Sarim Enterprise | "switch to sarim's company and show its settings and newest order" | Refused: the connection is locked to one company, so reconnect and pick the other one. It did not pass Sarim Enterprise's data off as the other company's |

**Which database answered:** after the ChatGPT run, `pg_stat_activity` showed 3 connections as `stockroom_enterprise_app` on `stockroom_enterprise` and 1 as `stockroom_app` on `neondb`. The USD setting written from Claude and then read back in ChatGPT exists only in the dedicated database, so both clients reached it through `HYPERDRIVE_ENTERPRISE`.

Screenshots: Claude captured these from the real chats in the app's browser pane, with the sidebars cropped off so my other chat titles don't show.

| File | What it shows |
| --- | --- |
| `claude.png` | Test 6: devtrainee as a member of sarim's company; the server's 403 for `update_company_settings` |
| `claude-admin-enterprise.png` | Test 8: devtrainee as admin of Sarim Enterprise; currency changed to USD |
| `chatgpt.png` | Test 10: the request to switch to sarim's company, refused |
| `chatgpt-company-settings.png` | Test 9: ChatGPT connected to Sarim Enterprise as Admin, sarim's company "Member, not connected", currency USD |
| `claude-shared-company.jpg` | Test 1: my main account in sarim's company, default settings and orders |

## Things I found on the way

- **Checking as the owner can look like a leak.** `neondb_owner` has `BYPASSRLS`, so when I set `app.tenant_id` to sarim's company and read `company_settings` in `stockroom_enterprise`, I still got Sarim Enterprise's USD row. It is the same single row, not a leak. Filtering on `org_id` showed it. Owner-run checks must always filter by company.
- **Disconnecting in Claude does not revoke the grant.** After I reconnected Claude to Sarim Enterprise, the refresh token for sarim's company was still in D1. A real product needs revocation on disconnect, or an admin view of active grants.
- **No password reset.** The server sends no email, so when I forgot devtrainee's first password, the only fix was to delete that test account, its company and its 141 rows in `stockroom_enterprise`, then sign up again through the still-pending invitation. Email verification and reset (`requireEmailVerificationOnInvitation`) are a later step.
- **A click on a stale picker does nothing.** The company-picker link is signed and expires after 10 minutes, so the picker must be used soon after Connect.
- **Claude sometimes refuses before calling a tool** (test 6). That's good UX, but it doesn't test the server, so I asked it to call the tool to see the server's own 403.

**Commit:** for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

## Reflection

- **What I learned:** Maine seekha ke multi-tenancy kaise work karti hai, companies ka data separate kaise rakha jata hai, aur Admin aur Member roles ke permissions kaise manage hote hain.
- **What was hard, and how I got past it:** Sab se challenging part company-level access control aur security thi. Maine different company connections, role permissions aur 113 automated tests ke through issues verify kiye.
- **What I'll learn next on my own:** Ab main authentication, database security, tenant isolation aur production-level MCP applications ki architecture ko aur deeply explore karunga.
