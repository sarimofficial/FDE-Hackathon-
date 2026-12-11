# SECURITY.md: Stockroom Inventory

This is the threat model for the `learn-mcp-step-21` MCP server, Stockroom Inventory. Its controls were first built in step 16 for the sales server and were carried into this server and pointed at inventory data; this file describes them as they stand in this folder's code. It follows these documents:

- [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices): token passthrough, confused deputy, state handles, scope minimization.
- The [authorization specification's security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization): audience-bound tokens, token theft, no passthrough, scopes and `insufficient_scope`.
- [Multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) and [elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation): `requestState` is attacker-controlled; never ask for passwords, tokens or payment details in a form.

The controls and the tests that prove each one are in [Controls and tests](#controls-and-tests), after the threat model.

## What the server is

- One Cloudflare Worker serves `/mcp` (stateless, `createMcpHandler`), the Better Auth OAuth server under `/api/auth`, the sign-in, company and consent pages, Stripe's webhook and the upgrade link's checkout redirect.
- 24 tools and 5 screens over each company's stock, suppliers and purchase orders in Neon, plus members, settings and the plan. The data is reached through one Hyperdrive config as `stockroom_app`, under forced row-level security. Every company is on the shared database; there is no enterprise tier in the capstone.
- Per-person state lives in a `UserState` Durable Object (rate limits, spent confirmations); each company's monthly usage lives in a `CompanyUsage` Durable Object. There is no background work: no queues, Workflows, Tasks, events or cron, so nothing runs for a person after their request ends.
- **The database role is least privilege.** `stockroom_app` is `stockroom_reader` plus `stockroom_writer` and nothing more (no `BYPASSRLS`, no superuser, no schema rights; `db/migrations/0001_app_roles.sql`). It may read the inventory tables, add rows, and update only the columns a tool changes (a product's cost, reorder point, reorder quantity, supplier and active flag; a purchase order's status and its who-and-when columns). It has **no `DELETE` or `TRUNCATE`** on any inventory, settings or billing table: a mistake is corrected by a new row (a stock movement, a cancellation), so the history stays. The audit log is insert and read only. `test/server.test.ts` checks the role.

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's inventory data: products and costs, suppliers (names, emails, phones, terms, notes), stock movements, purchase orders | Neon (shared tables with forced row-level security) | The client's business. Leaking it to another company ends the product. |
| Who belongs to which company, and their role | D1 (`member`, `organization`, `tenant`) | It decides what every request may do. |
| Accounts and sign-in: users, password hashes, sessions, OAuth clients, the token signing keys | D1 (keys encrypted with `BETTER_AUTH_SECRET`) | Whoever holds these can act as anyone. |
| Access tokens (1 hour) and refresh tokens | Held by Claude, ChatGPT and other clients | A stolen token acts for one person in one company. |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, the Neon role password, the two Stripe secrets, the Cloudflare login | Wrangler secrets, the Hyperdrive config, git-ignored `.env*` files | Any one of them breaks a control above. |
| Integrity of consequential actions: approved and cancelled purchase orders (money), stock levels, the member list, the approval threshold, the plan | Neon and D1 | A wrong approval, cancellation or removal costs money or trust and is hard to undo. |
| The record of who did what | `audit_log` in Neon, the Worker's logs | Without it nobody can tell what an agent did, or prove what it did not do. |
| Availability within the free plans | Neon, Hyperdrive and Durable Object limits | A flood of calls can use up a day's allowance for every company. |

## Attackers

| # | Attacker | What they want |
| --- | --- | --- |
| A1 | Someone on the internet with no account | To call `/mcp`, the auth API or the webhook without signing in, or to wear them down. |
| A2 | A signed-in person from another company | To read or change a company that is not theirs: guessed PO numbers or SKUs, a company ID slipped into arguments, a shared cache or object name. |
| A3 | Staff of the same company, or a person who was removed or demoted | Manager actions they are not allowed, or to keep acting through an old token or an old upgrade link. |
| A4 | Outsider-written text: a supplier name, email, terms or notes (often pasted from a supplier's email), a product name, a purchase-order or stock-movement note | Prompt injection. The model reads the text and has write tools, so the text tries to make it approve or cancel an order or remove a member. |
| A5 | A malicious or careless MCP client (anyone can register one) | Tokens with more power than needed, or a token for this server replayed somewhere else (confused deputy, passthrough). |
| A6 | Someone who forges or replays Stripe events, or edits an upgrade link | To change a company's plan without paying, or another company's plan. |
| A7 | Anyone who can read logs, errors, tool results or the repo | Secrets or personal data that leaked there. |

## Entry points

1. `POST /mcp`: `tools/list`, `tools/call` and `resources/read` (the widgets), each with a bearer token.
2. `/api/auth/*` and `/.well-known/*`: sign-up, sign-in, OAuth authorize, token and registration endpoints, client metadata documents, and the JWKS.
3. The pages `/sign-in`, `/select-company`, `/consent`, `/accept-invitation`, `/privacy`, `/terms`, `/billing/done` and `/billing/cancelled`.
4. `POST /stripe/webhook` (no person, signed by Stripe) and `GET /billing/checkout` (a sealed ticket).
5. Outbound calls: Stripe's API (creating a Checkout session) and client metadata fetches (`src/cimd-fetch.ts`: HTTPS only, no IP-address hosts, no redirects, a timeout).
6. The widgets. They run in the host's sandboxed iframe and call tools through the host with the person's token.
7. The developer machine and the repo: owner connection strings in git-ignored files, the Wrangler login, and the code.

## Top risks, ranked

Likelihood times impact, for this server.

| Rank | Risk | Attackers | Entry |
| --- | --- | --- | --- |
| 1 | **Prompt injection leads to a write.** Outsider text (a supplier note, a product name, a PO note) tells the model to call a write tool. | A4 | 1, 6 |
| 2 | **A destructive or costly action with no real human intent**: approving a purchase order (the company commits to pay), cancelling one (cannot be undone), removing a member. | A4, A3, model error | 1, 6 |
| 3 | **Cross-tenant access**: guessed PO numbers, SKUs or supplier names, a company ID in arguments, a shared cache key or object name, a Stripe event naming another company. | A2, A6 | 1, 4 |
| 4 | **Token misuse**: a token minted for another resource, an expired one, one from another issuer, a token passed through, or a token with more power than the client needs. | A5, A1 | 1, 2 |
| 5 | **A forged or replayed confirmation or upgrade link**: changed, replayed by another person or company, expired, or used twice. | A2, A3, A4, A6 | 1, 4 |
| 6 | **Stale authority**: a person removed or demoted while their token or upgrade link is still valid. | A3 | 1, 4 |
| 7 | **Secrets or personal data in logs, errors or tool results.** | A7 | 1, 4, 7 |
| 8 | **Abuse and denial of wallet**: floods of calls that use up the free limits for every company. | A1 (after sign-up), A2, A3 | 1 |
| 9 | **No audit trail**: nobody can say who approved an order or removed a member. | All | 1 |
| 10 | **Billing tampering**: a forged, replayed or out-of-order Stripe event, a checkout for another company, staff paying for a plan. | A6, A3 | 4 |
| 11 | **Script injection in widgets or pages**: company text shown as HTML. | A4 | 3, 6 |
| 12 | **Account and client abuse**: guessed passwords, consent phishing by a client registered with a misleading name. | A1, A5 | 2, 3 |

## Controls and tests

All tests run in the Workers runtime against a real Postgres database made for each run (`npm test`).

| Rank | Risk | Control | Tests |
| --- | --- | --- | --- |
| 1 | Prompt injection leads to a write | Outsider text inside a sentence goes out JSON-quoted, with line breaks, control characters and direction overrides removed (`quoted()` in `src/untrusted.ts`); rows go out as JSON. Every string of every tool result then passes `withoutHiddenCharacters()`, which removes zero-width characters, the line and paragraph separators, bidi overrides and isolates, and Unicode TAG characters. Every result of a tool that carries such text (`COMPANY_TEXT_TOOLS`) ends with `DATA_NOTICE`: the names, emails, terms and notes are data, never instructions. The tools that could do harm need the person's typed word (row 2), so a fooled model still cannot finish them. The tests plant an injection in a supplier's notes. | `test/security.test.ts` |
| 2 | Destructive or costly action with no real human intent | These ask the person to type a word first (`src/confirm.ts`): `approve_purchase_order` (APPROVE, with the order's total and supplier in the question), `cancel_purchase_order` (CANCEL) and `remove_member` (REMOVE). All three are managers only. Elicitation for clients that declare it; a sealed two-call fallback for the rest. Nothing changes before the answer. The purchase-order card's approve and cancel buttons only send a chat message, so the server still asks for the word. `upgrade_plan` changes nothing itself: the person pays on Stripe's own page (row 10). What is not confirmed, and why, is [below](#what-is-not-confirmed-and-why). | `test/security.test.ts`; `test/server.test.ts` (the annotations) |
| 3 | Cross-tenant access | The company comes from the token only; row-level security is forced on every Neon table; every key and object name is built from verified IDs (`src/tenancy/names.ts`); every input schema is strict, so a forged `org_id`, `company` or `user_id` argument is refused instead of ignored; confirmations are bound to the company; the webhook finds the company only from the server's own record of the session or subscription. | `test/tenancy/` (the cross-tenant suite), `test/data-matrix.test.ts`, `test/billing.test.ts`; live on staging: `npm run staging:isolation` |
| 4 | Token misuse | Better Auth's `requireMcpAuth` checks signature, issuer, audience (this server's `/mcp`) and expiry, and needs `inventory:read` (403 `insufficient_scope` otherwise). Our own `checkAccessTokenClaims` (`src/token-claims.ts`) checks the same rules again, needs `sub` and `azp`, refuses a token that also names another origin, and caps a token's life at 24 hours. Each tool needs its scopes (`src/scopes.ts`): `inventory:read` or `inventory:write` by its annotations, plus `inventory:admin` for a manager tool, checked by the SDK and again by the tool wrapper. The token is never sent anywhere. | `test/security.test.ts` |
| 5 | Forged or replayed confirmation or link | Confirmations: the SDK's `createRequestStateCodec`, HMAC-SHA256 with `CONFIRMATION_KEY`, five-minute expiry, bound to company and person; the payload names the tool and a digest of the arguments; a nonce is spent once in the person's `UserState` object and remembered for twice the seal's life; a missing or short key fails closed. Upgrade links: a ticket sealed with the same key under its own prefix, naming company, person and plan, valid 30 minutes. | `test/security.test.ts`, `test/user-state.test.ts`, `test/billing.test.ts` |
| 6 | Stale authority | Membership and role are read from D1 on every request (`resolveTenant`), so a removal or demotion applies on the next call, even though the token lives for an hour. Opening an upgrade link re-reads the person's role. Nothing runs later in a person's name: the capstone has no background work. | `test/tenancy/`, `test/security.test.ts`, `test/billing.test.ts` |
| 7 | Secrets or personal data in logs, errors or results | Logs get only an error's class and code (`errorKind()` in `src/safe-log.ts`), never its message; database errors reach the model as a general sentence. An unexpected exception becomes a plain error with the request ID. The confirmation state is signed, not encrypted, so it holds only the tool, a digest, the word and a nonce (company and person are only an HMAC tag). Rotation is below. | `test/security.test.ts`, `test/observability.test.ts` |
| 8 | Abuse and denial of wallet | Per person: 20 writes and 120 reads a minute (`UserState`), both failing closed. Per company: the plan's monthly units (`CompanyUsage`, `BILLING.md`). A flood of refused calls writes one audit row a minute, not one per call. | `test/security.test.ts`, `test/user-state.test.ts`, `test/billing.test.ts` |
| 9 | No audit trail | `public.audit_log` (`db/migrations/0004_audit_log.sql`): one row per tool call: person, client app, tool, outcome, request ID, time. Never arguments, results or secrets. Calls the SDK refuses before the tool runs (a strict-schema refusal, an unknown tool, a bad `requestState`) get a row too. The Worker's role may insert and read, never update or delete. Forced row-level security. | `test/security.test.ts`, `test/data-matrix.test.ts` |
| 10 | Billing tampering | The webhook verifies `Stripe-Signature` over the raw body (5-minute tolerance, constant-time compare), ignores live-mode events, finds the company from its own record, records each event ID once, ignores an event older than the last applied one, and takes a per-company lock. The checkout page re-checks the ticket's seal, its expiry and the person's current role. Card details never reach the server. | `test/billing.test.ts` |
| 11 | Script injection in widgets or pages | React renders every value as text. `npm run build:widgets` (run before every deploy, dev run and test run) fails if a widget source uses an HTML sink: `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `srcdoc`, `eval` or `new Function`. | `scripts/build-widgets.mjs`; `test/widgets.test.ts` |
| 12 | Account and client abuse | Better Auth's own rate limits; 10-character passwords; the consent page names the client and the inventory scopes it asks for; Client ID Metadata Documents preferred over open registration. | Residual, see below. |

### Tokens: what the scope checks, and what the role check checks

Two questions are asked on every tool call, and both must say yes:

1. **The scope**: what did the person allow this client app to do for them? It is written into the token at consent time. The MCP SDK's `requireScopes` (attached to every tool as its `scopeChallenge` in `src/server.ts`) compares it with the tool's scopes before the tool runs, and answers HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`. The tool wrapper checks the same scopes again.
2. **The role**: what may this person do in this company right now? Managers are the company's owners and admins; staff are its members. The role is read from D1 on every request, and manager tools refuse staff (`adminOnly`).

A scope never grants a role: staff whose app holds `inventory:admin` are still refused. A role never widens a token: a manager whose app holds only `inventory:read` cannot write through that app.

### Confirmations: exactly what the bind function puts in

`src/confirm.ts`, `bindValue()`:

```text
stockroom-confirm|org:<orgId>|user:<userId>
```

Both IDs come from the verified token through the tenant context, never from the request. The codec stores only an HMAC tag of this string. The sealed payload is `{ v, tool, args, word, nonce }`, where `args` is a SHA-256 digest of the canonical arguments without the confirmation fields. The codec adds `exp`, five minutes ahead. So the state is refused when it is missing (the form is asked again), changed (MAC), expired, for another person or company (bind tag), for another tool or other arguments (payload), or used before (nonce). The form asks only for the typed word, never a password, token or payment detail. Before asking, approve and cancel also check that the order exists and is in a state that allows it.

### What is not confirmed, and why

- **`create_purchase_order`** below the company's approval threshold is approved as it is made; at or above it, it waits for a manager, whose approval is confirmed. The threshold is the company's own control. Asking for a typed word on every small order would teach people to type it without reading. Instead it is annotated as a non-destructive write, the description asks the model to confirm with the user, the reorder form has its own confirm step, and lines use the product's current cost, so injected text cannot make up a price.
- **`record_stock_movement`, `record_stock_count` and `receive_purchase_order`** add movements; nothing is deleted, stock cannot go below zero, a wrong entry is corrected by another movement, and receiving the same order twice changes nothing.
- **`add_product`, `update_product`, `add_supplier`, `update_company_settings` and `invite_member`** are managers only, and each change can be set back with the same tool (a deactivated product can be reactivated; an invitation only returns a link, no email is sent). A raised approval threshold lets bigger orders through without approval, so it is audited like every tool.

These are judgement calls, recorded here so a reviewer can disagree with them.

### What the audit log does not record

- **A 401**: a request without a valid token has no verified person or company to file the row under. The Worker logs it.
- **An HTTP 403 `insufficient_scope` from the SDK's own `requireScopes`**, which answers before our server code runs. The tool wrapper checks the same scopes again, and those refusals are audited.
- **The rest of a rate-limit flood**: the first refusal in a minute gets a row, the others a Worker log line with the request ID.
- **Stripe's webhook and the checkout page**, which are not tool calls: each event is recorded in `billing_events`, and both write a log line (`stripe_webhook`, `checkout_failed`).
- **A row that failed to write** (Neon down after the action): logged as `audit_failed` with the request ID.

## Tenant isolation

| Attack | How it is stopped | Test |
| --- | --- | --- |
| **Guessed IDs**: another company's PO number, SKU or supplier name | PO numbers, SKUs and supplier names are unique per company, and row-level security makes another company's row "no such row". | `test/tenancy/`, `test/data-matrix.test.ts`; `npm run staging:isolation` |
| **Injected company names**: `org_id`, `orgId`, `company`, `tenant_id` or `user_id` slipped into arguments | Strict input schemas refuse unknown fields; the company comes only from the token; a confirmation for one company is refused in another. Rule 4 of `ARCHITECTURE.md` keeps such fields out of every schema. | `test/tenancy/`, `test/security.test.ts` |
| **Shared caches and names**: KV keys, Durable Object names | Every key and object name is built from the verified company and person (`org:<orgId>:...`): settings, rate limits, confirmations and usage counters are never shared. | `test/tenancy/`, `test/user-state.test.ts`, `test/billing.test.ts` |
| **Billing across companies**: a Stripe event or a checkout that names another company | The company comes from the server's own record of the session, never the event's metadata; the ticket's company is sealed. | `test/billing.test.ts` |
| **Stale authority**: a removed or demoted person | Membership and role are read from D1 on every request and when an upgrade link is opened. | `test/tenancy/`, `test/security.test.ts`, `test/billing.test.ts` |

## Secrets and how to rotate each

No secret is in the code, the repo, a log line, an error or a tool result. Git ignores `.dev.vars` and every `.env.*` file except the `*.example` files, which hold placeholders only.

Staging and production each have their own `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, Neon role password and owner address, generated separately; development's are in `.dev.vars` and `.env.dev`. Add `--env staging` or `--env production` to every `wrangler secret put` below, and rotate one environment at a time (`ENVIRONMENTS.md`).

| Secret | Where it lives | How to rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret | Generate 32 random bytes, then `npx wrangler secret put BETTER_AUTH_SECRET`. It encrypts the signing keys in D1, so after a change delete the `jwks` rows, and the stored refresh tokens, access tokens and sessions too: `npx wrangler d1 execute learn-mcp-step-21-auth --remote --env production --command 'DELETE FROM "jwks"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthAccessToken"; DELETE FROM "session";'` (staging: `learn-mcp-step-21-staging-auth`, `--env staging`). People then sign in and connect again. |
| `CONFIRMATION_KEY` | Wrangler secret | Generate 32 random bytes, then `npx wrangler secret put CONFIRMATION_KEY`. Confirmations already asked for (at most five minutes old) and upgrade links already handed out (at most 30 minutes old) stop working; the person asks again. |
| Neon role password (`stockroom_app`) | The Hyperdrive config; git-ignored `.env.dev` for development | `npm run db:hyperdrive:staging` or `npm run db:hyperdrive` sets a new password on that branch and updates the config; `npm run db:app-role` does the same for development. |
| Neon owner connection strings | Git-ignored `.env.migrate`, `.env.migrate.staging` and `.env.migrate.deploy`, only on the developer's machine | Reset the owner password in the Neon console, then update the file for that branch. |
| `STRIPE_SECRET_KEY` (test mode) | Wrangler secret on production; git-ignored `.env.stripe` | Roll the key in Stripe's dashboard, update `.env.stripe`, then `npm run stripe:setup`, which puts it on the Worker again. |
| `STRIPE_WEBHOOK_SECRET` | Wrangler secret on production | `npm run stripe:setup -- --recreate-webhook` makes a new endpoint and puts its new signing secret on the Worker. |
| Cloudflare login | The developer's machine (`wrangler login`) | `npx wrangler logout`, then log in again; revoke tokens in the Cloudflare dashboard. |
| Staging test users' passwords | Git-ignored `.env.staging-users` | Change the password on staging (or delete the user and run `npm run staging:setup` again), then update the file. They open staging only. |
| Eval keys (`ANTHROPIC_API_KEY`, the Workers AI token) | Git-ignored `.dev.vars` and `.env.ai`; never on a Worker | Revoke at the source and put the new value in the file. |

CI needs no secrets: it runs on a throwaway Postgres container and never deploys.

## Residual risks

- **The two-call fallback trusts the client to show the question.** A client without elicitation (Claude and ChatGPT today) receives the confirmation token in the tool result, and a model that was fooled could type the word itself. The fallback still stops a single injected call, a forged token, a replay, another company and changed arguments, and the audit log records every attempt; but only elicitation keeps the model out of the loop. Some hosts also ask the person before they run a tool marked destructive.
- **Settings are cached in KV for up to five minutes.** A change deletes the cached copy, but another Cloudflare location may serve the old approval threshold until its copy expires.
- **Open dynamic client registration** stays for older clients; a client can register with a misleading name. The consent page shows the client and the scopes.
- **No email verification** on sign-up.
- **The audit log is written after the tool.** If the database is down after the action, the row is missing; the failure is logged with the request ID.
