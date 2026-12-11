# Distribution: getting Stockroom's server listed

What a directory listing needs, for Anthropic's connector directory (Claude) and OpenAI's apps directory (ChatGPT),
and where this server stands on each item. Nothing has been submitted yet: submitting is Stockroom's decision.

## Checklist

| Item | Claude directory | ChatGPT directory | Status |
| --- | --- | --- | --- |
| Remote server over HTTPS (Streamable HTTP at `/mcp`) | required | required | done: `https://learn-mcp-step-20.alikhan41744.workers.dev/mcp` |
| Sign-in with OAuth (no static bearer token) | required | required | done: Better Auth OAuth 2.1 with PKCE, Client ID Metadata Documents |
| Every tool has a title and correct annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) | required | required | done: `test/server.test.ts` checks every tool |
| Clear tool descriptions written for the model, no hidden instructions | required | required | done; reviewed in step 16 |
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
account and membership, the company's sales records, one audit row per tool call without arguments or results, the
plan and Stripe's subscription IDs; card details go to Stripe only), where (Cloudflare and Neon, companies kept apart
by row-level security), that nothing is sold or used for training, and how to ask for deletion. Both pages are drafts written for the bootcamp: Stockroom's own lawyer reviews them before a real
listing.

## Test account plan

Reviewers get a company of their own, never a real customer's:

1. Create a reviewer user with a fresh address and a long random password, given to the reviewers only through the
   directory's submission form (never in this repository).
2. Make them the **owner** of a new company "Reviewer Demo" with the demo data seeded (`npm run db:seed:deploy`
   with that company's ID), on the **Pro** plan so every tool, including bulk imports and reports, can be tried.
3. Add a second user as a plain **member** of the same company, so reviewers can see a member refused an upgrade.
4. After the review, remove both users and the company.

## Screenshots

Five PNGs, 1280 px wide, with no real person's or company's data (the demo company only) and no email addresses:

1. `get_my_plan` with its usage meter and the upgrade buttons.
2. The sales dashboard (step 19) for "what did we sell this quarter?".
3. The orders table widget.
4. A limit reached: the answer that says the month's limit is used up and when it resets.
5. The cost confirmation before a year-long report.

`claude.png` and `chatgpt.png` in this folder are the bootcamp's evidence for this step, not the listing set.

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
