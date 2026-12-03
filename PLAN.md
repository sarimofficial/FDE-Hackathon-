# ShelfSense AI: implementation plan

*Smarter Inventory. Less Waste. More Profit.*

This is my plan for the FDE Hackathon (bootcamp `panaversity/learn-mcp`, submitted from `sarimofficial/FDE-Hackathon-`). [HACKATHON-PLAN.md](HACKATHON-PLAN.md) holds the day-by-day schedule and the step checklist. This file holds the product plan, the decisions behind it, the risks and the remaining work.

**Rule for this file:** a box is ticked only with evidence: a passing test, a live URL, a screenshot or a pushed tag. Nothing here is ticked yet unless it says so.

## Product identity (in my words)

1. **App Name:** ShelfSense AI
2. **App Idea:** AI-powered inventory intelligence and loss prevention system that helps businesses track stock, detect expiring products, reduce dead stock, optimize purchasing, and minimize financial losses.
3. **MCP Integration:** A secure, multi-tenant MCP server that enables business owners to manage inventory, access interactive dashboards, receive AI recommendations, and approve purchase orders directly through Claude and ChatGPT.

## 1. Two kinds of requirement

| Kind | Source | What it covers |
| --- | --- | --- |
| **Official (graded)** | Each step's README, `SUBMITTING.md` §9, `AGENTS.md` | Steps 1 to 20 build the **Stockroom sales assistant**, and Step 21 builds a capstone that meets the requirements table. These are graded out of 10 and pass at 7. |
| **ShelfSense (my product)** | My own brief | The inventory, expiry, dead stock, overstock, loss and purchasing features. They live **only in Step 21** (`step-21-capstone-mcp-app/`), and the parts beyond the Step 21 table are optional. |

Step 21's prerequisite is "Step 20, and every step before it". So ShelfSense code isn't written before Steps 1 to 20 are done. Everything I learn in those steps (Workers, tools, Better Auth, Neon, row-level security, tenancy, widgets) is what ShelfSense is built from.

## 2. Repository status (3 Dec 2026)

| Item | Status | Evidence |
| --- | --- | --- |
| Bootcamp files (22 step folders, docs, skills, AGENTS.md) | Present, synced to upstream `ad3eb75` | `git log`, merge commit `4787732` |
| Repo public | ✅ | GitHub API: `"visibility": "public"` |
| Step 00 | 7 checks passed. Reflection, commit and tag not done. | `step-00-readiness-check/NOTES.md` (uncommitted) |
| Steps 01 to 21 | Not started. Each folder has only the bootcamp README. | `find step-*` shows no learner files |
| Tags | None | `git tag` is empty |
| Worker code, `package.json`, wrangler config | None yet | Repo root and step folders |

## 3. Versions checked (npm, 3 Dec 2026)

| Package or tool | Version | Note |
| --- | --- | --- |
| Node.js | 24.22.3 (user install) | The bootcamp needs ≥ 24.22.1. Claude's shell must put the user install first on PATH. |
| Wrangler | 4.170.0 | |
| `agents` (Cloudflare, for `createMcpHandler`) | 0.34.1 | Lists `@modelcontextprotocol/server` 2.4.0 as an optional peer, which fits the AGENTS.md rule |
| `@modelcontextprotocol/server` (SDK v2) | 2.4.0 | Never `@modelcontextprotocol/sdk` (v1) and never `McpAgent` |
| `@modelcontextprotocol/ext-apps` | 2.0.4 | MCP Apps widgets (Step 9 on) |
| `zod` | 4.6.7 | |
| `typescript` | 7.0.2 | Type-check only (`wrangler types && tsc`) |
| `better-auth` | 1.7.29 | Step 4 on |
| `vitest` / `@cloudflare/vitest-plugin` | 5.1.2 / 1.10.2 | Each step pins its own versions at the time it is built |

## 4. Where my brief conflicts with the official rules

These are decided in favour of the official rules. Each one is something I can explain in a defence video.

| My brief says | Official rule | Decision |
| --- | --- | --- |
| Organization switching | AGENTS.md: the company comes only from the verified token, chosen when the user connects. "There is no switch-company tool." | No switch tool in MCP. To change company, the user reconnects. A future web app may switch at sign-in. |
| Roles: owner, manager, staff, viewer | Step 21 example: staff and manager. Better Auth's organization plugin gives owner, admin and member, and supports custom roles. | Start with **owner, manager, staff** (enough for approvals). Add viewer only if a client asks. |
| About 36 MCP tools | Step 2 teaches few, well-described tools; too many tools make the model choose badly. | Group them into about 12 to 15 tools, for example one `get_inventory_risks` with a `kind` filter (`expiry`, `dead_stock`, `overstock`, `low_stock`) instead of four tools. Final list decided in Step 21 planning. |
| `.env.example` | Bootcamp: `.dev.vars` locally, `.dev.vars.example` committed, `wrangler secret put` in production | Use `.dev.vars.example`. Migration scripts read the owner connection string from a git-ignored file. |
| Neon, D1, KV, pgvector, Durable Objects, Queues, Workflows, Tasks, Events, Workers AI, all in ShelfSense | Step 21: build every Core row plus **at least two** justified extras. "An extra you add without a client need costs points." | Core rows plus two or three extras that a real client needs (candidates in §6). The rest get one line each on why they're left out. |
| A 24-screen standalone web dashboard (Next.js or Vite), Tailwind, Recharts | North star: screens appear in the chat from intent. No self-hosted chat front end. Keep dependencies minimal and widget payloads small. | Already P2 in my brief. Not built during the hackathon. In-chat widgets (Steps 9, 19, 21) come first. Chart library chosen in Step 9 by bundle size. |
| A model writes the recommendations | Sampling is deprecated in the 2026-07-28 spec. | The server computes every number with fixed SQL and TypeScript rules. Claude or ChatGPT only explains them. |
| Live Stripe subscriptions | Step 20: Stripe **test mode** only | Test mode, clearly labelled |
| Linting | Not in the bootcamp stack | Type check plus tests are the gate. A linter only if it costs no extra setup. |

## 5. ShelfSense architecture (Step 21)

```
 Claude, ChatGPT (widgets via MCP Apps)        [P2: web dashboard → /api]
        │  /mcp, Streamable HTTP, OAuth
        ▼
 Cloudflare Worker: learn-mcp-step-21
   Better Auth + organization plugin ─────► D1 (auth data only)
   Tenant context: orgId, userId and role from the verified token,
                   membership re-checked on every request
   Tools (Zod input and output, annotations, audit log on writes)
   Inventory intelligence (pure TypeScript functions, unit-tested):
     expiry bands · dead stock · overstock · low stock and reorder · loss
   Approvals: elicitation (sealed requestState) + two-call fallback
        │  Hyperdrive (query caching off)
        ▼
 Neon Postgres: org_id on every row, FORCE row-level security,
                connector role without BYPASSRLS
```

The formulas (all deterministic, each tested with known inputs and outputs):

- **Inventory cost value** = available quantity × unit cost.
- **Days of stock** = current stock ÷ average daily sales. With zero sales, it is "no sales in the window", not infinity.
- **Expiry bands:** expired · ≤ 3 days · ≤ 7 · ≤ 15 · ≤ 30 · healthy · no expiry date. Expiry is tracked per batch, sold first-expired-first-out (FEFO), and expired stock is never recommended for sale.
- **Expiry exposure** = expected unsold quantity before expiry × unit cost, where expected sold = average daily sales × days left.
- **Dead stock:** no sales for 30, 60 or 90 days (configurable), or "insufficient data" when the sales history is too short.
- **Reorder point** = average daily sales × lead time + safety stock. Suggested quantity accounts for stock on hand, reserved stock and incoming orders.
- **No double counting:** each unit is counted once, in its worst risk category.
- Money is stored as `numeric` in Postgres and handled in integer minor units in TypeScript.
- **Labels:** every result is marked *actual loss*, *value at risk*, *estimated loss* or *recovery opportunity*, with the formula, inputs and timestamp.

## 6. Step 21 requirements table → ShelfSense

| Row | Core or extra | ShelfSense feature |
| --- | --- | --- |
| Remote server, good tools | Core | Products, batches, stock movements, suppliers, purchase orders, risks, recommendations |
| Sign-in, many companies | Core | Owner, manager and staff per company |
| Tenant isolation everywhere | Core | Row-level security, tenant-scoped keys, cross-tenant suite with two demo companies |
| Business data (3NF) | Core | Products, categories, warehouses, batches, stock movements, sales, suppliers, supplier products, purchase orders and lines, approvals, recommendations, audit log |
| Screens in the chat | Core | Inventory overview, expiry risk table, dead stock list, purchase-order card with approve and reject, recommendation card |
| Safe against attack | Core | Threat model, audience checks, least privilege, approvals before PO approval and write-off, injection test on supplier and product notes |
| Proven and observable | Core | Unit tests for every formula, integration tests, 25-prompt eval, structured logs |
| Production | Core | Staging and production, CI/CD, rollback |
| A price | Core | Plans backed by Cloudflare and Neon costs |
| **Candidate extras** | Extra | **Know-how:** a `weekly-reorder-review` skill. **Background work:** CSV import of stock counts. **Multi-step job with waiting:** PO approval → order sent → wait for delivery → reminders. **Search by meaning:** supplier return policies. |

Pricing hypotheses (to be checked with a real client in CLIENT.md): Starter $19, Professional $49, Business $99 per month, Enterprise custom. There is also a service offer (inventory health audit, weekly loss-prevention report).

## 7. Milestones and dates

| Milestone | Steps | Target | Defence video |
| --- | --- | --- | --- |
| 0. Ready | 00 | 3 Dec | No |
| 1. A remote MCP server | 01 to 04 | 3 to 7 Dec | Yes, at Step 4. Submit the form. |
| 2. Business data and retrieval | 05 to 08 | 8 to 12 Dec | Yes, at Step 8 |
| Buffer and final form update | none | 13 Dec | No |
| 3 to 5 | 09 to 18 | After the deadline | At 10, 15 and 18 |
| 6. A product, ShelfSense | 19 to 21 | After the deadline | At 21 |

Each step follows the same loop: read the step README and its `Learn first` lessons, then paste its prompts. I review each change, run the tests and the checklist, grade and improve the work toward 9.5 (Dr. Gilsdorf method), and screenshot it in Claude and ChatGPT. Then I write NOTES.md (live URL plus reflection in my own words), commit, tag and push in GitHub Desktop.

## 8. Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Time: about 75 hours left, but Steps 1 to 20 take about 110 to 140 | ShelfSense won't be built by 13 Dec | Quality first on Steps 1 to 4 (Foundation), then go as far toward Step 8 as possible. The hackathon page says "an outstanding partial submission beats a rushed complete one". |
| Secrets pasted into chat (it has happened twice) | An unrotated secret is an automatic fail | Rotate at once. Secrets go only into `.dev.vars` or `wrangler secret put`, typed by me, never into chat. |
| A cross-tenant leak | Automatic fail | Cross-tenant suite from Step 7, run before every commit |
| Old Node on PATH in some shells | MCP Inspector won't start | Profile puts Node 24.22.3 first. Check `node --version` at the start of each step. |
| ChatGPT custom-connector support differs from Claude's | Lose the ChatGPT points | Test both clients every step. Plain tools as the fallback. |
| Free-plan limits (10 D1 databases, Neon branches) | Blocked at a later step | One D1 database per step from Step 5. Clean up following `docs/costs-and-cleanup.md`. |
| Stray Cloudflare Worker connected to the repo root (`fde-shelfsenseai-hackathon`) | A failed build on every push | Deleted on 3 Dec. Workers deploy per step as `learn-mcp-step-NN`. |
| No global git config (stale `Z:\.gitconfig.lock`) | Commits outside this repo lack an identity | This repo has a local identity. Delete the lock file myself later. |

## 9. Remaining tasks

**Now (Step 00):**
- [x] Reset the Neon `neondb_owner` password (pasted into chat on 3 Dec; I reset it the same day)
- [x] Delete the Cloudflare Worker `fde-shelfsenseai-hackathon` (3 Dec: Workers & Pages shows "No projects found")
- [x] Write my 3 reflection lines in `step-00-readiness-check/NOTES.md`
- [x] Commit `step-00: readiness check` (`d5753b6`), tag `step-00-done`, push (verified on GitHub, 3 Dec)
- [x] Commit `plan: ShelfSense plan and progress` (`aed4dc2`)

**Next (Step 01):** a minimal remote MCP server with `createMcpHandler` on Workers, deployed as `learn-mcp-step-01`, tested in the MCP Inspector, Claude and ChatGPT.

**After the deadline:** P2 items from my brief: standalone web dashboard, advanced forecasting, barcode scanning, mobile app, Shopify and ERP integration, email notifications, live billing.
