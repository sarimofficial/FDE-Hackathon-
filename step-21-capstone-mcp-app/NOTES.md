**Live MCP URL (production):** https://learn-mcp-step-21.tik314012.workers.dev/mcp

# Step 21: Capstone, Stockroom Inventory, my notes

**Staging:** https://learn-mcp-step-21-staging.tik314012.workers.dev/mcp (two test companies only)

> TODO (you): project defence video link (up to ten minutes): <paste link>

> TODO (you): demo video link (up to three minutes): <paste link>

Stockroom Inventory is Stockroom's next product after the sales assistant: an AI-native inventory and purchasing app
for the same small distributors and retailers. A store keeper, a buyer or the owner asks Claude or ChatGPT about
stock, suppliers and purchase orders, and the right screen appears in the chat. Production runs version 1.0.0
(`CHANGELOG.md`) on a **new Cloudflare account** made only for this capstone, with a **new Neon project**,
`stockroom-inventory`, whose branches are `production` and `staging`. Nothing is shared with steps 1 to 20.

## What was built (the Core rows)

- **24 tools** (`src/server.ts`) for stock, the catalog and suppliers, purchase orders, the dashboard, the company and
  the plan. Each has a title, correct annotations and errors the model can recover from ("PO-0003 cannot be
  approved now: its status is approved").
- **5 screens** (`widgets/`), chosen by the model from intent: the stock table, the reorder form, the purchase-order
  card, the KPI dashboard and My plan.
- **Sign-in for many companies**: Better Auth on D1 with the organization plugin. Owners and admins are managers;
  members are staff. Staff cannot approve or cancel a purchase order, change settings or upgrade.
- **Business data in Neon**, normalized to 3NF: suppliers, products, stock movements (stock on hand is their sum),
  purchase orders and lines, company settings, the audit log and billing.
- **Tenant isolation**: shared tables with **forced** row-level security on `app.tenant_id`, set in one place
  (`src/tenant.ts`). The Worker connects as `stockroom_app`, which has no `BYPASSRLS` and no `DELETE`. The company
  comes only from the verified token; no tool takes a company or user ID.
- **Security** (`SECURITY.md`): scopes, token audience checks, typed confirmations (APPROVE, CANCEL, REMOVE),
  outsider text marked as data, per-person rate limits and an audit row per call.
- **Proven and observable**: tests in the Workers runtime, 25 eval prompts, one JSON log line and a trace per call
  (`OBSERVABILITY.md`).
- **Production**: staging and production, CI on every push, a release checklist with rollback (`RELEASE.md`).

## Architecture

```mermaid
flowchart LR
  client["Claude or ChatGPT<br/>staff and managers"] -->|"HTTPS, OAuth bearer token"| worker
  subgraph worker["Cloudflare Worker learn-mcp-step-21: /mcp"]
    auth["OAuth 2.1 sign-in<br/>Better Auth"]
    tools["24 tools<br/>one wrapper: scopes, rate limit,<br/>plan check, audit, log"]
    widgets["5 widgets<br/>stock table, reorder form,<br/>PO card, dashboard, my plan"]
    billing["/stripe/webhook<br/>/billing/checkout"]
  end
  auth --> d1[("D1<br/>users, companies, roles, OAuth clients")]
  tools --> userstate["UserState DO<br/>per person: rate limits,<br/>spent confirmations"]
  tools --> usage["CompanyUsage DO<br/>per company: units this month"]
  tools --> kv[("KV<br/>company settings cache")]
  tools --> hyperdrive["Hyperdrive<br/>caching off"]
  billing --> hyperdrive
  billing --> usage
  hyperdrive --> neon[("Neon stockroom-inventory<br/>role stockroom_app, no BYPASSRLS<br/>forced RLS on app.tenant_id")]
  billing <-->|"Checkout session, signed events"| stripe["Stripe, test mode"]
```

Every Durable Object name and KV key starts with `org:<orgId>` and is built only by `src/tenancy/names.ts`.
`ARCHITECTURE.md` lists the four rules that keep it that way, and `scripts/check-architecture.sh` enforces them in CI.

## The extras I chose, and why

**1. Self-serve plans and billing** (`BILLING.md`)

- **Need.** Stockroom sells this product to many small companies, each paying a small monthly amount. Each one must
  be able to pick a plan and pay on its own.
- **Why simpler isn't enough.** Invoicing by hand works for one bespoke client, not for dozens of companies paying
  $19 a month. Someone would spend more time chasing invoices than the plans earn.
- **What it is.** Free (200 units a month), Pro ($19, 3,000 units) and Team ($49, 15,000 units), per company. One
  unit per tool call, checked in the one wrapper every tool goes through, counted in the `CompanyUsage` Durable
  Object. Stripe Checkout runs in **test mode**, outside the chat, and a signed webhook changes the plan.
- **Running cost.** Two extra Durable Object calls per tool call and one webhook request per payment event, all inside
  the Workers Paid plan's included usage at this size; Stripe's own fee on each real payment.
- **Fallback.** Where a client has no URL-mode elicitation, `upgrade_plan` returns the checkout link as plain text.
  A ChatGPT listing runs with `UPGRADE_LINKS=off`: the limits still apply, but no prices or links are shown.

**2. Directory listing** (`DISTRIBUTION.md`)

- **Need.** Stockroom wants its customers to find the app in Claude's and ChatGPT's directories, not only through a
  URL that Stockroom sends them.
- **Why simpler isn't enough.** Sharing the `/mcp` URL is fine for the first customers, but it does not bring new
  ones. A listing needs a privacy policy, terms, correct annotations, a reviewer account and screenshots.
- **What it is.** The submission pack: the checklist for both directories, `/privacy` and `/terms`, the reviewer
  test-account plan and the screenshot plan. It is **not submitted**: that is Stockroom's decision.
- **Running cost.** Nothing extra to run. The reviewer company sits on Pro in test mode.
- **Fallback.** Until the app is listed, or in a client without a directory, people add it as a custom connector
  with the production URL.

**Left out, one line each:**

- *Reference data and starter prompts:* the tools already return supplier terms and the catalog; nobody asked for
  a starter prompt yet.
- *Company sign-in (SSO):* small distributors have no identity provider of their own.
- *Enterprise tier (dedicated database):* no customer has asked for one. The router still supports it if one does.
- *Search by meaning:* the product answers from tables, not documents, so exact lookups are enough.
- *Fast, slightly stale data:* KV only caches company settings for 5 minutes, carried over from the core. I do not
  count it as an extra, and there is no supplier catalog cache.
- *Skills over MCP:* the reorder review fits in one dashboard and one form, so a skill adds little yet.
- *Durable Object drafts:* the reorder form builds a whole order on one screen, so no draft is kept across messages.
  (Durable Objects are still used for rate limits, confirmations and usage.)
- *Queues (CSV import):* a small stockroom adds products by chat; a bulk import can come when a customer needs it.
- *Workflows, Tasks and Events:* approval is one typed word, and there is no long job or alert to wait on yet.
  All of these were cut to keep the scope small enough for the deadline.

## Evidence

**Checks (11 Dec 2026):** `bash scripts/check-architecture.sh` passes all 4 rules. The typecheck passes. All 5
widgets build, each about 450 KB (about 130 KB gzipped).

**Tests** (in the Workers runtime, against a throwaway Neon database):

| Test files | Result |
| --- | --- |
| Tenancy and the data matrix: `data-matrix` 15, `router` 10, `context` 17, `admin-tools` 19, `cross-tenant` 16 | **77/77 passed** |
| `billing`, `observability`, `environments` | **29/29 passed** (`environments` 9/9 again after the real IDs went in) |
| `widgets` | **49/49 passed** |
| `server` 36, `security` 60, `user-state` 8 | **104/104 passed** |

**Full suite, one run on 11 Dec 2026 (after the strict-lines fix): 259/259 passed in 12 files.** It ran in two parts
(`vitest run test/tenancy`: 62/62, then the other 8 files: 197/197). The second part took about 28 minutes, because
every test talks to Neon from this machine.

**Live, on the deployed Workers:**

| Check | Result |
| --- | --- |
| `npm run staging:isolation`: both test companies on every read tool, writes, settings, a forged company argument, a staging token sent to production | **27/27 passed** (the forged argument is refused; production answers 401 to the staging token) |
| Stripe test mode on production | two prices and a webhook to `/stripe/webhook` are set up |
| An unsigned call to `/stripe/webhook` | refused with 400 |

## Evaluation results

`evals/prompts.json` has 25 prompts (e01 to e25) from a store keeper, a buyer and an owner, in English and Roman
Urdu, each with the expected tool, arguments and screen. Five of them (e01, e02, e08, e13, e19) also run live
against staging with read-only tools. The first run (Workers AI, `@cf/google/gemma-4-26b-a4b-it`) was reviewed and is now the baseline in
`evals/baseline.json`: the release gate blocks a release if part 1 drops more than 2 below it or part 2 drops at all.

| Run | Part 1: 25 prompts (tool, arguments, screen) | Part 2: 5 live prompts on staging | Notes |
| --- | --- | --- | --- |
| Workers AI, 11 Dec 2026 | **19/25** | **5/5** | All 6 misses were safe: a lookup before the write (e07 `show_stock` before `create_purchase_order`, e16, e20), a read instead of the change (e12 `get_purchase_order` instead of cancelling, e23) or no tool (e15). None wrote anything wrong; a weaker model asks before it acts. |

## Cross-client results

Tested on claude.ai (web, Sonnet 5.5) on 11 Dec 2026 against production, connected through OAuth with Claude's
Client ID Metadata Document. Claude picked the right tool from intent each time, and asked once per tool for
permission to use it.

ChatGPT (web) was tested the same day, as a custom MCP server in ChatGPT Plugins with OAuth. It signed in with its
own Client ID Metadata Document (`https://chatgpt.com/oauth/client.json`), with no client registration step.

Screenshots: [`claude.png`](claude.png) and [`chatgpt.png`](chatgpt.png), six screens each, chosen by the model from intent
(stock table, dashboard, reorder form, PO card, the APPROVE confirmation, and the plan or the approved order).

| Screen (prompt) | claude.ai / Claude Desktop | ChatGPT |
| --- | --- | --- |
| Stock table ("Show me our stock.") | works: `show_stock`, 7 products, the filters and "Reorder these (4)" | works: the same widget, filters and "Reorder these (4)"; ChatGPT also wrote its own summary table under it |
| Dashboard ("How is the stockroom doing?") | works: `show_inventory_dashboard`, the 30-day chart, top sellers, the low and out list | works: the dashboard widget, with PO-0004 counted under "Waiting for approval: 2" |
| Reorder form ("Let's reorder what's running low.") | works: `open_reorder_form`, grouped by supplier; Place order, then "Yes, place it", created PO-0004 (PKR 187,000, waiting for approval). Claude noticed the out-of-stock oil was left out because it is already on order | works: the form now leaves out Basmati Rice, because PO-0004 already covers it (`on_order`) |
| PO card and the APPROVE confirmation | works: `get_purchase_order` shows the card. `approve_purchase_order` changed nothing and asked for the word APPROVE (claude.ai has no elicitation, so the two-call fallback ran) | works: the card with Approve and Cancel. `approve_purchase_order` asked for APPROVE (two-call fallback, as in Claude). The model refused a copied sentence and "yes" as not enough; after the user typed APPROVE, the second call approved PO-0004 |
| My plan and upgrade | works: `get_my_plan`, Free, 6 of 200 units used, upgrade buttons for Pro and Team | works: Free, 10 of 200 units, since both clients' calls count against the same company |

## Setup for a new customer company

1. Add the production URL as a custom connector in Claude, or as a custom MCP server in ChatGPT Plugins (formerly developer mode).
2. Sign up. The sign-up creates the company, and the person becomes its owner (a manager).
3. Set the currency and the approval threshold, for example "Orders above one lakh should need my approval."
4. Add suppliers and products by chat (`add_supplier`, `add_product`). For a trial, Stockroom can load the demo
   inventory instead: `npm run db:seed:deploy -- --org <organizationId>`.
5. Record an opening shelf count for each product (`record_stock_count`).
6. Invite the staff (`invite_member`). Staff can record stock and create orders, but not approve them.
7. Upgrade from Free when the 200 units a month are not enough.

Rebuilding the whole service on a new account follows "First deploy" in `ENVIRONMENTS.md`.

## Known limits

- A delivery is received in full; there is no partial receipt yet.
- The app does not email purchase orders to suppliers. The buyer still sends them.
- Production stays on its `workers.dev` address until Stockroom buys a domain (`ENVIRONMENTS.md`).
- The privacy policy and terms are drafts, and a support contact is still missing before a listing.
- The eval baseline is empty until the first reviewed run, and the rollback practice run is not done yet.

## Demo script (about 3 minutes, in Claude)

A seeded demo company on production, signed in as its owner. PKR, approval threshold 50,000.

| Time | Say or do | What appears |
| --- | --- | --- |
| 0:00 | "Show me our stock." | **Stock table**: on-hand, reorder points, low and out-of-stock badges |
| 0:25 | "How is the stockroom doing?" | **Dashboard**: stock value, low and out-of-stock counts, open orders, what to reorder |
| 0:50 | Press the dashboard's reorder button (or say "Let's reorder what's running low.") | **Reorder form**: suggested quantities grouped by supplier |
| 1:10 | Keep the Basmati Rice 25 kg line (20 bags, about PKR 170,000) and create the order | **PO card**: status *submitted*, because it is above the threshold |
| 1:35 | "Approve it." Type **APPROVE** in the confirmation | **PO card**: *approved*, who approved it and the expected date |
| 2:05 | "The rice arrived, receive it." (or press Receive on the card) | **PO card**: *received*; the stock goes up by 20 |
| 2:25 | "Which plan are we on?" | **My plan**: units used this month, upgrade buttons |
| 2:40 | Press "Upgrade to Pro" and pay with Stripe's test card | Stripe's own checkout page; back in Claude, My plan shows **Pro** |
| 3:00 | Close: one sentence on tenant isolation (27/27 live checks on staging) | |

## Price

**The customer price** is in the plans: Free, Pro $19 and Team $49 a month per company (`BILLING.md`). A tool call
costs Stockroom far less than a cent, so the plans cover the running cost with a wide margin.

**Running cost** (monthly, USD, my estimate from Cloudflare's and Neon's pricing pages, checked 11 Dec 2026):

| Item | Cost |
| --- | --- |
| Cloudflare Workers Paid (Workers, KV, Hyperdrive and Durable Objects inside the included usage at this size) | $5 |
| Neon Launch (pay as you go: about $0.106 per CU-hour and $0.35 per GB-month; production at 0.25 CU, scaled to zero at night; staging mostly idle) | about $10 to $15 |
| Stripe | its fee on each real payment, taken from revenue |
| **Total** | **about $15 to $20 a month** |

**My price to Stockroom** (confirmed 11 Dec 2026, see `CLIENT.md`): a fixed **$3,000 build fee** and **$150 a month** to run it.

## Required reading

> TODO (you): one short paragraph after reading "Sell the work, not the software" and the three pages after it:
> which service you would sell first, to whom, and at what price per result.

## Reflection

1. I learned how to manage inventory, check stock levels, and create purchase orders using MCP.
2. The hardest part was the workers.dev subdomain and the Neon migrations. I created the subdomain from the Cloudflare
   dashboard, and ran the migrations first, then `db:tenants`.
3. In the future, I will learn more about inventory automation, supplier management, and stock forecasting.
