# Step 20: Billing and distribution, my notes

**Live MCP URL (production):** https://learn-mcp-step-20.alikhan41744.workers.dev/mcp

Copied from step 19 on 11 Dec 2026. Production runs version 1.2.0 (`CHANGELOG.md`), Worker version `4c24a9d7`.
Like step 19, step 20 has no staging environment: its resources are production only (`ENVIRONMENTS.md`). The
account's Hyperdrive limit (10 configs) was full, so I deleted step 18's two staging configs to make room, and its
5-cron limit was full, so I removed step 18 staging's cron trigger.

## What was built

- **Three plans** (`src/billing/plans.ts`, explained in [`BILLING.md`](BILLING.md)): Free (200 units a month, no
  background work), Pro (3,000 units, $19 a month) and Team (15,000 units, $49 a month), sold through Stripe in
  **test mode only**. Every tool call costs 1 unit. Imports and sales reports cost extra, by size. `get_my_plan` and
  `upgrade_plan` are free, so a company at its limit can still see its plan and upgrade.
- **Usage is counted per company in a Durable Object** (`CompanyUsage`, named `org:<orgId>` with the tenant helper),
  checked before every tool call from the one wrapper all tools go through, so a tool added later cannot skip it.
  The object counts and checks in one step, so 20 calls at once with 15 units left give exactly 15 passes.
- **`get_my_plan`** (read-only) with a small widget: plan, units used this month, the reset date, what background
  work is included, and upgrade buttons for owners and admins.
- **`upgrade_plan`** (owners and admins only). It asks the client to open Stripe's checkout page with **URL-mode
  elicitation**. A client without it gets the same link as plain text. The link is a signed ticket for one company,
  one person and one plan, valid for 30 minutes. The server re-checks the person's role when the link is opened. Card
  details never pass through the chat or this server.
- **A Stripe webhook** (`POST /stripe/webhook`) checks Stripe's signature (HMAC-SHA256, at most 5 minutes old) and
  takes the company only from our own checkout record, never from data in the event. Each event is applied once
  (the event ID is a primary key), and an older event never overwrites a newer one. It handles a completed checkout,
  a subscription change and a cancellation.
- **Cost confirmation:** an import or a report that would use 5% or more of the monthly units asks first, with a
  form-mode elicitation (the step 16 sealed `requestState`), and says how much of the plan it uses.
- **Plan checks at run time:** a queued import or a report that is already running checks the company's plan again
  before it writes. If the subscription was cancelled meanwhile, it stops with "the company's plan no longer includes
  imports" and writes nothing.
- **Distribution:** [`DISTRIBUTION.md`](DISTRIBUTION.md) has the directory checklists for Claude and ChatGPT, a
  privacy policy and terms (also served at `/privacy` and `/terms`), the reviewer test-account plan and the
  screenshot plan. A ChatGPT listing may not sell or link to checkout, so `UPGRADE_LINKS=off` keeps the limits but
  drops plans, prices and links ("Plan changes are not offered through this app.").
- **A demo setting, `FREE_MONTHLY_UNITS`**: it can only lower the Free limit, never raise it. It is 200 (no change)
  in every environment. For the screenshots it was 5 in production for about an hour, so the limit could be reached
  in five calls, then I set it back to 200.

## How a payment flows

1. An admin calls `upgrade_plan` (or presses an upgrade button in the widget).
2. The client opens our `/billing/checkout?t=<ticket>` link. The server checks the ticket and the person's current
   role, then creates a Stripe Checkout session and redirects there.
3. The person pays on Stripe's own page (test card `4242 4242 4242 4242`).
4. Stripe calls `/stripe/webhook`. The signature is checked, the event is recorded once, and the plan changes.
5. `get_my_plan` reads the plan from Neon, so it shows the new plan at once.

## Evidence

**Checks (local, 11 Dec):** typecheck and `scripts/check-architecture.sh` ("all 4 rules hold") pass.

**Tests** (in the Workers runtime, file by file):

| Test file | Result |
| --- | --- |
| `billing` (new, 16 tests: limits, concurrency, member refused, forged/expired/old links, webhook signature, duplicate and older events, cancellation stops queued work) | **16/16 passed** |
| `widgets`, `imports`, `dashboard`, `environments` | **31/31, 37/37, 14/14, 9/9 passed** |
| `reports` | 32 passed, none failed |
| `security` | 60/61 locally; the signed-token check is fixed and passes in CI (below) |
| `user-state` | 10/12; the 2 failures are 30-second timeouts on 21 calls in a row. **Step 19's same file fails the same 2 tests on this computer**, so it is the network to Neon from here, not step 20 |
| `cross-tenant`, `data-matrix`, `server` | too slow to finish against Neon from here (timeouts, the same as in steps 18 and 19); they run in CI (`step-20-ci.yml`) on every push |

`environments` failed at first because staging is not provisioned in step 20; the test now checks that production
has real IDs and that staging carries only the "not provisioned" marker. The cross-tenant sweep now also probes
`get_my_plan` and `upgrade_plan` with the other company's IDs, and the data matrix's query check covers the billing
reads (`PLAN_SQL`, `LAST_EVENT_SQL`, `CHECKOUT_PLAN_SQL`). Those additions were not run to the end locally, for the
reason above.

**CI, 11 Dec 2026 (commit `e2b2f36`): every test passes**, the architecture check and the tests in the Workers runtime
(the cross-tenant suite, then every other file, `data-matrix` and `server` included). CI had failed on every push
before, on test expectations that step 20 had outgrown:
- `server`: the tool list did not include `get_my_plan` and `upgrade_plan`.
- `data-matrix`: the three billing tables were missing from its table list, and it allowed only one policy per
  table. It now covers them, and checks that the two Stripe lookup policies only read.
- `security`: the signed-token check called a tool, and every tool call now checks the plan in Neon, which the
  Worker cannot reach in tests. It now proves the token with `tools/list`.
- `reports`: the two Workflows-engine tests mocked `save-report`, but the engine ignores a falsy mocked result
  and ran the real step. `save-report` now returns `true` to go on (as in step 19) and a reason to stop.

**Live, in production (11 Dec 2026, Stripe test mode):**

| What I did | What happened |
| --- | --- |
| `get_my_plan` on a new company | Free, 0 of 200 units, upgrade buttons for Pro and Team |
| `upgrade_plan` to Pro, paid with 4242 | `checkout.session.completed` applied once, plan `pro / active`, `get_my_plan` shows 3,000 units |
| Cancelled the test subscription in Stripe | `customer.subscription.deleted` applied once, plan back to Free |
| Six `list_orders` calls with the Free limit at 5 | calls 1 to 5 ran; call 6 was refused: "Monthly limit reached … Nothing was done", with an upgrade link |
| Paid again from that link, in Claude | Pro again, `get_my_plan` shows 5 of 3,000 used (the refused call cost nothing), `list_orders` works |

Two problems came up during the live test, and both are fixed:

- **Stripe refused to create a checkout** until the Stripe account had a name ("you must set an account or business
  name"). I named it Stockroom. Our log only said `Error`, so the checkout error now logs Stripe's own message
  (`StripeApiError`). It never contains the key or a card.
- **A link that failed once kept failing.** The idempotency key was the same for the whole life of a link, and Stripe
  keeps the answer for a key for a day, errors included. The key now also has the current minute: a double click
  still gets one session, and a link that failed can be tried again.

## Cross-client results

| | claude.ai | ChatGPT |
| --- | --- | --- |
| `get_my_plan` widget | rendered; Free 5 of 5 (100%, red bar), then Pro 5 of 3,000 | rendered; Pro 0 of 3,000, then Free 5 of 5 |
| Call over the limit | refused with the limit message and the link; Claude did not start a payment itself and asked first | refused with the same message and link |
| Upgrade | the link from the refused call opened Stripe's test checkout | `upgrade_plan` returned the link as text; the widget's button asked "Open external link?" |

One difference: ChatGPT also drew its own "Available upgrades" cards with an "Upgrade to Pro" button under the
widget. That button belongs to ChatGPT's answer, not to the server, and does nothing. Only the widget's buttons and
the server's link open checkout.

## Screenshots

- [`claude.png`](claude.png): claude.ai, three parts: the Free limit reached (5 of 5), the next call refused with an
  upgrade link, and `get_my_plan` showing Pro after a test-mode upgrade, with `list_orders` working again.
- [`chatgpt.png`](chatgpt.png): ChatGPT, three parts: `get_my_plan` showing Pro after a test-mode upgrade, the Free
  limit reached after the cancellation, and the sixth call refused.

Only the chat area is in the pictures. The signed checkout ticket in the links is blurred, because it carries the
company and user IDs.

## Reflection

1. Maine seekha ke company ka plan, monthly usage limits aur subscription status `get_my_plan` se check kar sakte hain.
2. Mujhe multiple tool calls aur usage limit test karne mein mushkil hui, lekin main ne samjha ke Free plan ki limit complete hone par next call block ho jati hai.
3. Aage main khud billing integration, subscription management aur usage tracking ko aur deeply seekhunga.
