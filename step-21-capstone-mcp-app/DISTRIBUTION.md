# Distribution: getting Stockroom Inventory listed

The directory listing is one of the two extras I chose for the capstone: Stockroom Inventory is a product that
customers should find in Claude's and ChatGPT's directories. This is the submission pack: what a listing needs, for
Anthropic's connector directory (Claude) and OpenAI's apps directory (ChatGPT), and where this server stands on
each item. Nothing has been submitted: submitting is Stockroom's decision. The server is live on production.

## Checklist

| Item | Claude directory | ChatGPT directory | Status |
| --- | --- | --- | --- |
| Remote server over HTTPS (Streamable HTTP at `/mcp`) | required | required | done: `https://learn-mcp-step-21.tik314012.workers.dev/mcp` (`ENVIRONMENTS.md`) |
| Sign-in with OAuth (no static bearer token) | required | required | done: Better Auth OAuth 2.1 with PKCE, Client ID Metadata Documents |
| Every tool has a title and correct annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) | required | required | done: `test/server.test.ts` checks every tool |
| Clear tool descriptions written for the model, no hidden instructions | required | required | done; the eval set (`evals/prompts.json`) measures tool and screen choice once the server is deployed |
| Privacy policy at a public URL | required | required | done: `/privacy` |
| Terms of service at a public URL | recommended | required | done: `/terms` |
| Support contact | required | required | to do: Stockroom gives a support address before submitting |
| Test account for the reviewers | required | required | plan below |
| 3 to 5 screenshots (PNG) | required | required | plan below |
| Widgets use only the standard MCP Apps API | – | – | done: no `window.openai`, no Claude-only calls |
| Payments happen outside the chat | – | required | done: Stripe Checkout in the browser, never a form in a widget |
| No upgrade prompts in a listed ChatGPT app | – | required (digital goods are sold outside the app) | done: the `UPGRADE_LINKS` setting, below |

## Privacy policy and terms

`/privacy` and `/terms` are served by the Worker (`src/pages.ts`). The privacy page says what the server stores (the
account and membership, the company's inventory records: products, suppliers, stock movements and purchase orders;
one audit row per tool call without arguments or results; the plan and Stripe's subscription IDs; card details go to
Stripe only), where (Cloudflare and Neon, companies kept apart by row-level security), that nothing is sold or used
for training, and how to ask for deletion. Both pages are drafts written for the bootcamp: Stockroom's own lawyer
reviews them before a real listing.

## Test account plan

Reviewers get a company of their own, never a real customer's, on production:

1. Create a reviewer user with a fresh address and a long random password, given to the reviewers only through the
   directory's submission form (never in this repository).
2. The sign-up makes their own company, so they are its **owner**. Seed it with the demo inventory (`npm run db:seed:deploy -- --org <organizationId>`). Upgrade it to **Pro** through the test-mode
   checkout, so the limit never gets in the way of a review.
3. Invite a second user as plain **staff** (a member) of the same company, so reviewers can see staff refused a
   manager tool (approving a purchase order) and an upgrade.
4. After the review, remove both users and the company.

## Screenshots

Five PNGs, 1280 px wide, with no real person's or company's data (the demo company only) and no email addresses:

1. The stock table (`show_stock`) for "what is running low?".
2. The reorder form (`open_reorder_form`) with suggested quantities grouped by supplier.
3. The purchase-order card after a manager approves an order, with the typed APPROVE confirmation before it.
4. The inventory dashboard (`show_inventory_dashboard`) for "how is the stockroom doing?".
5. `get_my_plan` with its usage meter and the upgrade buttons (on a demo company with `FREE_MONTHLY_UNITS` lowered,
   it can also show the limit reached and when it resets).

`claude.png` and `chatgpt.png`, the bootcamp's evidence for this step, are taken after the deploy and are not the
listing set.

## A ChatGPT listing hides upgrade links

ChatGPT's app directory does not allow an app to sell digital goods or send people to buy them from inside the
chat. So a deployment listed there runs with:

```jsonc
"UPGRADE_LINKS": "off"
```

in its `vars`. With it off, `get_my_plan` still shows the plan and the usage but no upgrade buttons, the limit
message says the limit is reached and when it resets but nothing about plans or prices, `upgrade_plan` answers
"Plan changes are not offered through this app.", and `/billing/checkout` returns 404. Billing itself (limits, webhook,
cancellations) works the same. The Claude listing can keep `"on"`.
