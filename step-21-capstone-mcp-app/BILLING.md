# Billing: plans, usage and how a payment changes a plan

Self-serve billing is one of the two extras I chose for the capstone: Stockroom Inventory is sold to many small
companies, so each one picks a plan and pays by itself. Stripe runs in **test mode** only: no real card is ever
charged, the setup script refuses a live key, and the webhook ignores live-mode events.

## The three plans

| Plan | Price (Stripe, monthly) | Units per month |
| --- | --- | --- |
| Free | $0 (no Stripe subscription) | 200 |
| Pro | $19 | 3,000 |
| Team | $49 | 15,000 |

The plans live in code (`src/billing/plans.ts`) and differ only in their units: every tool works on every plan.
Each company's plan lives in Neon (`company_plan`, migration `0005_billing.sql`), under the same row-level security
as every business table. A company with no row is on Free. A subscription that is past due or cancelled gets the
Free plan's limits at once, whatever the plan column says.

A demo setting, the `FREE_MONTHLY_UNITS` variable in `wrangler.jsonc`, can **lower** the Free limit (1 to 199) so a
reviewer or a screenshot reaches the limit in a few calls. It can never raise it; a missing or bad value keeps 200.

## What a unit is, and why

A plan is priced on what a company makes Stockroom spend, and every tool call costs about the same to run: one
Worker request, a Neon transaction or two through Hyperdrive (the tool's own work and its audit row), and two
Durable Object calls (the person's rate limit and the company's usage counter). So the rule is simple:

| Action | Units | Why |
| --- | --- | --- |
| Any tool call | 1 | the cost above, the same for a read, a purchase order or a stock count |
| `get_my_plan`, `upgrade_plan` | 0 | a company at its limit must still see why and be able to upgrade |

A call refused earlier (missing scope, rate limit, an argument the strict schema refuses) costs nothing. The unit is
spent before the tool runs, so a call that then ends in an error the model can read (an unknown SKU,
too little stock) still costs one. A confirmed action (approving or cancelling a purchase order, removing a member)
is two calls, the question and the answer, so it costs two units. In money: a Pro unit is about $0.006 and a Team
unit about $0.003.

## How usage is counted (and why 20 calls at once cannot cheat)

Each company has one `CompanyUsage` Durable Object, named `org:<orgId>` by the tenant helper `companyObjectName`
(`src/tenancy/names.ts`) from the verified company, never from tool input. It keeps a counter per calendar month
(UTC) in its SQLite storage. A charge is one synchronous method: it reads the counter, checks the limit and adds the
units with no `await` in between, so the object handles one charge at a time. Twenty concurrent calls with 15 units
left give exactly 15 answers and 5 refusals (`test/billing.test.ts`). A charge is all or nothing, and a refused call
changes nothing.

The check runs in the one wrapper every tool is registered through (`src/server.ts`, `src/billing/meter.ts`), so a
tool added later cannot skip it. If the plan or the count cannot be read, the call is refused (fail closed). The
object keeps a copy of the plan for up to 5 minutes, and the webhook tells it to forget that copy when the plan
changes, so an upgrade or a cancellation applies on the next call. At the limit, an owner or admin gets an upgrade
link; staff are told to ask one.

## How a payment changes a plan

1. An owner or admin asks to upgrade. `upgrade_plan` checks the role, then gives a link to
   `/billing/checkout?t=...`: through a **URL-mode elicitation** where the client supports it, or as a plain link in
   the answer. `get_my_plan`'s widget opens the same link with `app.openLink`. The chat never handles payment.
2. The link carries a sealed ticket (company, person, plan, 30-minute expiry, HMAC with the server's confirmation
   key). Opening it re-checks that the person is **still** an owner or admin of that company, then creates a Stripe
   Checkout session and records the session ID against the company in Neon before the browser goes to Stripe.
3. The person pays on Stripe's page (Stripe's test card).
4. Stripe calls `/stripe/webhook`. The server:
   - verifies the `Stripe-Signature` header (HMAC-SHA256 of `timestamp.body`, 5-minute tolerance, constant-time
     compare) and refuses anything else with 400;
   - acts only on `checkout.session.completed`, `customer.subscription.updated` and
     `customer.subscription.deleted`, and answers 200 to everything else;
   - finds the company from **its own record** of the Checkout session (or of the subscription), through narrow
     row-level security lookup policies. It never trusts the event's metadata or `client_reference_id`, so an event
     naming company B cannot change B's plan;
   - takes a per-company advisory lock, records the event ID (a duplicate changes nothing) and compares the event's
     `created` time with the last applied one (an older event cannot undo a newer one);
   - updates `company_plan` and tells the usage object to forget its copy. If Neon cannot be reached it answers 500,
     so Stripe tries again later.

A cancellation (`customer.subscription.deleted`) moves the company to Free with status `canceled`, and the Free
limits apply from the next call.

## Setup and secrets

- `npm run stripe:setup` (reads the test key from the git-ignored `.env.stripe`) creates the two products and
  monthly prices (found again by lookup key), writes the price IDs into `env.production.vars`, creates the webhook
  endpoint for the three events, and sets `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` on the production Worker
  through wrangler's stdin, never printed. Run it after the first production deploy, then deploy again. Done on
  11 Dec 2026: both prices and the webhook exist in test mode, and production was redeployed with the price IDs.
- Price IDs are not secrets and live in `wrangler.jsonc` (staging and development keep `price_not_set`). The two Stripe
  values are Worker secrets only. Staging has no Stripe setup, so its upgrade links answer "Payments are not set up".
- Development and the tests run without Stripe: tests sign their own events with a test-only secret.
