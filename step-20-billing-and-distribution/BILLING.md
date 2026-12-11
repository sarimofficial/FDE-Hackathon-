# Billing: plans, usage and how a payment changes a plan

Step 20 turns the Stockroom sales server into something a company pays for. Stripe runs in **test mode** only: no
real card is ever charged, and the setup script refuses a live key.

## The three plans

| Plan | Price (Stripe, monthly) | Units per month | Background work (bulk imports, sales reports) |
| --- | --- | --- | --- |
| Free | $0 (no Stripe subscription) | 200 | no |
| Pro | $19 | 3,000 | yes |
| Team | $49 | 15,000 | yes |

The plans live in code (`src/billing/plans.ts`) and each company's plan lives in Neon (`company_plan`, migration
`0017_billing.sql`), under the same row-level security as every business table. A company with no row is on Free.
A subscription that is past due or cancelled gets the Free plan's limits at once, whatever the plan column says.

## What a unit is, and why

A plan is priced on what a company makes Stockroom spend, so the units follow the cost of running each tool:

| Action | Units | Why |
| --- | --- | --- |
| Any tool call | 1 | one Worker request, one or two Neon transactions through Hyperdrive, a Durable Object call |
| `get_my_plan`, `upgrade_plan` | 0 | a company at its limit must still see why and be able to upgrade |
| Bulk import | 1 + 1 per 10 rows | each batch is a queue message and a Neon transaction per row group |
| Sales report for a year | 1 + 250 | a Workflow with several steps that reads every order of the year |

An action that would use **5% or more of the month's units** (a year-long report on Pro is 251 of 3,000, 8%) asks
the person first with a form-mode elicitation that states the cost and the share of the plan, and only spends the
units when they type YES (a plain two-call fallback for clients without elicitation).

## How usage is counted (and why 20 calls at once cannot cheat)

Each company has one `CompanyUsage` Durable Object, named `org:<orgId>` by the tenant helper `companyObjectName`
(`src/tenancy/names.ts`) from the verified company, never from tool input. It keeps a counter per calendar month (UTC) in its SQLite storage. A charge is one synchronous
method: it reads the counter, checks the limit and adds the units with no `await` in between, so the object handles
one charge at a time. Twenty concurrent calls with 15 units left give exactly 15 answers and 5 refusals
(`test/billing.test.ts`). A charge is all or nothing: a 251-unit report with 200 left is refused and spends nothing.

The object keeps a copy of the plan for up to 5 minutes, so most calls do not touch Neon. The webhook tells the
object to forget its copy when the plan changes, so an upgrade or a cancellation applies on the next call.

## How a payment changes a plan

1. An owner or admin asks to upgrade. `upgrade_plan` checks the role, then gives a link to
   `/billing/checkout?t=...`: through a **URL-mode elicitation** where the client supports it, or as a plain link in
   the answer. `get_my_plan`'s widget opens the same link with `app.openLink`. The chat never handles payment.
2. The link carries a sealed ticket (company, person, plan, 30-minute expiry, HMAC with the server's key). Opening
   it re-checks that the person is **still** an owner or admin of that company, then creates a Stripe Checkout
   session and records the session ID against the company in Neon before the browser goes to Stripe.
3. The person pays on Stripe's page (test card 4242 4242 4242 4242).
4. Stripe calls `/stripe/webhook`. The server:
   - verifies the `Stripe-Signature` header (HMAC-SHA256 of `timestamp.body`, 5-minute tolerance, constant-time
     compare) and refuses anything else with 400;
   - finds the company from **its own record** of the Checkout session (or of the subscription), through narrow
     row-level security lookup policies. It never trusts the event's metadata or `client_reference_id`, so an event
     naming company B cannot change B's plan;
   - takes a per-company advisory lock, records the event ID (a duplicate changes nothing) and compares the event's
     `created` time with the last applied one (an older event cannot undo a newer one);
   - updates `company_plan` and tells the usage object to forget its copy.

A cancellation (`customer.subscription.deleted`) moves the company to Free with status `canceled`. Background work
already queued re-checks the plan in Neon before each import batch and before a report saves its draft, so it stops
with the reason "the company's plan no longer includes background work".

## Setup and secrets

- `npm run stripe:setup` (reads the test key from the git-ignored `.env.stripe`) creates the two products and
  monthly prices (found again by lookup key), writes the price IDs into `env.production.vars`, creates the webhook
  endpoint for the three events, and sets `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` on the production Worker
  through wrangler's stdin, never printed. Then `npm run deploy:production`.
- Price IDs are not secrets and live in `wrangler.jsonc`. The two Stripe values are Worker secrets only.
- Development and the tests run without Stripe: tests sign their own events with a test-only secret.
