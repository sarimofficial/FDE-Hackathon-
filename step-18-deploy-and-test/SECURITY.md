# SECURITY.md: Stockroom's sales assistant (step 16)

This is the threat model for the `learn-mcp-step-18` MCP server. It was written before any step 16 code change, from step 15's code (copied into this folder) and these documents:

- [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices): token passthrough, confused deputy, state handles, scope minimization.
- The [authorization specification's security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization): audience-bound tokens, token theft, no passthrough, scopes and `insufficient_scope`.
- [Multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) and [elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation): `requestState` is attacker-controlled; never ask for passwords, tokens or payment details in a form.

The fixes and the tests that prove each one are in [Fixes and tests](#fixes-and-tests), after the threat model.

## What the server is

- One Cloudflare Worker serves `/mcp` (stateless, `createMcpHandler`), the Better Auth OAuth server under `/api/auth`, and the sign-in, company and consent pages.
- About 30 tools over each company's sales data in Neon. The data is reached through Hyperdrive as `stockroom_app`, under forced row-level security. An enterprise company has its own database and role.
- Background work runs in the same Worker:
  - a queue for CSV order imports, with a dead-letter queue;
  - a Workflow for the year-end sales report;
  - MCP Tasks;
  - an events outbox with a queue, webhook delivery, and a cron sweep every 10 minutes.
- Per-person state lives in a `UserState` Durable Object (drafts, the write limit). Per-company event subscriptions live in a `CompanyEvents` Durable Object.

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's sales data: orders, customers (names, emails, cities), products, prices, reports, imports, events | Neon (shared tables with row-level security, or the company's own database) | The client's business. Leaking it to another company ends the product. |
| Who belongs to which company, and their role | D1 (`member`, `organization`, `tenant`) | It decides what every request may do. |
| Accounts and sign-in: users, password hashes, sessions, OAuth clients, the token signing keys | D1 (keys encrypted with `BETTER_AUTH_SECRET`) | Whoever holds these can act as anyone. |
| Access tokens (1 hour) and refresh tokens (30 days) | Held by Claude, ChatGPT and other clients | A stolen token acts for one person in one company. |
| Secrets: `BETTER_AUTH_SECRET`, the confirmation key, Neon role passwords, webhook signing secrets, the Cloudflare login | Wrangler secrets, Hyperdrive configs, git-ignored `.env*` files, the `CompanyEvents` objects | Any one of them breaks a control above. |
| Integrity of consequential actions: orders, published reports, the member list, policies, settings | Neon and D1 | A wrong removal, approval or import costs money or trust and is hard to undo. |
| The record of who did what | Logs today; no audit table before step 16 | Without it nobody can tell what an agent did, or prove what it did not do. |
| Availability within the free plans | Neon, Hyperdrive, Workers AI and Durable Object limits | A flood of calls can use up a day's allowance for every company. |

## Attackers

| # | Attacker | What they want |
| --- | --- | --- |
| A1 | Someone on the internet with no account | To call `/mcp` or the auth API without signing in, or to wear it down. |
| A2 | A signed-in person from another company | To read or change a company that is not theirs: guessed IDs, a company ID slipped into arguments, a shared cache or object name. |
| A3 | A member of the same company, or a person who was removed or demoted | Admin actions they are not allowed, or to keep acting through an old token or background job. |
| A4 | Outsider-written text: a customer or product name, a CSV value, a policy rule, an event payload | Prompt injection. The model reads the text and has write tools, so the text tries to make it remove a member, approve a report or import orders. |
| A5 | A malicious or careless MCP client (anyone can register one) | Tokens with more power than needed, or a token for this server replayed somewhere else (confused deputy, passthrough). |
| A6 | A webhook subscriber, or a URL given to `events/subscribe` | To make the Worker call internal addresses (SSRF), or to learn other companies' events. |
| A7 | Anyone who can read logs, errors, tool results or the repo | Secrets or personal data that leaked there. |

## Entry points

1. `POST /mcp`: `tools/list`, `tools/call`, `resources/*`, `skills/*`, `tasks/*` and `events/*`, each with a bearer token.
2. `/api/auth/*` and `/.well-known/*`: sign-up, sign-in, OAuth authorize, token and registration endpoints, client metadata documents, and the JWKS.
3. The pages `/sign-in`, `/select-company`, `/consent` and `/accept-invitation`.
4. Background handlers with no person in front of them: the import queue and its dead-letter queue, the events queue, the report Workflow's steps, and the cron sweep.
5. Outbound calls: webhook POSTs, DNS over HTTPS, client metadata fetches, and Workers AI.
6. The widgets. They run in the host's sandboxed iframe and call tools through the host with the person's token.
7. The developer machine and the repo: owner connection strings in git-ignored files, the Wrangler login, and the code.

## Top risks, ranked

The ranking is likelihood times impact for this server as it stood at the end of step 15.

| Rank | Risk | Attackers | Entry | Step 15 controls | Gap before step 16 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Prompt injection leads to a write.** Text written by an outsider (a CSV value or a customer name) tells the model to call a write tool. | A4 | 1, 4 | Some tool results say "data, not instructions". The 20 writes a minute limit. | Most results that carry company text do not mark it. A destructive tool runs on the model's word alone. Nothing records what was called. |
| 2 | **A destructive or irreversible action with no real human intent**: `remove_member`, `approve_report`, `bulk_import_orders`, `clear_draft`, replacing a policy document. | A4, A3, model error | 1 | Descriptions ask the model to confirm. Admin checks run against D1. | No confirmation from the person. A tool description is a request, not a control. |
| 3 | **Cross-tenant access**: guessed report, import or event IDs, a company name or ID injected into arguments, a shared cache key or object name. | A2 | 1, 4, 6 | The company comes from the token only. Row-level security is forced. The tenant router. Names are built from verified IDs. The cross-tenant suite. | Covered, but step 16 must prove it again for every new path (confirmations, the audit log) and keep the four checks in one place. |
| 4 | **Token misuse**: a token minted for another resource, an expired one, one from another issuer, a token passed through to another service, or a token with more power than the client needs. | A5, A1 | 1, 2 | `requireMcpAuth` checks the signature, issuer, audience (`/mcp`) and expiry. No outbound call carries the token. | Scopes are never checked: every token can call every tool. Nothing in our own code or tests proves the audience, issuer and expiry rules. |
| 5 | **A forged or replayed confirmation**: a `requestState` that was changed, replayed by another person or another company, used after it expired, or used twice. | A2, A3, A4 | 1 | None. There are no confirmations yet. | Every confirmation added in step 16 needs a seal, a binding, an expiry and a one-time use. |
| 6 | **Stale authority in background work**: a person removed or demoted while their import, report or event delivery is still running. | A3 | 4 | The import consumer re-checks the admin role. The Workflow re-checks before publishing. The events consumer re-checks membership. | The report run saves the draft without a check. The dead-letter consumer and the sweep run with no stated identity. |
| 7 | **Secrets or personal data in logs, errors or tool results.** | A7 | 1, 4, 7 | Database errors log only the Postgres code. | Several handlers log the raw `error.message`, which can quote row values or URLs. Rotation is not written down. |
| 8 | **Abuse and denial of wallet**: floods of reads, task or event calls that use up the free daily limits for every company. | A1 (after sign-up), A2, A3 | 1 | 20 writes a minute per person, only for tools. | No limit on reads, `tasks/*` or `events/subscribe`. |
| 9 | **No audit trail**: nobody can say who removed a member or approved a report. | All | 1 | Some `created_by` and `approved_by` columns. | No audit log of tool calls. |
| 10 | **SSRF through webhooks**: a subscription URL that points at internal or link-local addresses, or a DNS record that changes after the check. | A6 | 5 | HTTPS only, DNS over HTTPS, private and reserved ranges refused, no redirects. | The gap between the DNS check and the fetch (DNS rebinding). |
| 11 | **Script injection in widgets or pages**: company text shown as HTML. | A4 | 3, 6 | React escapes text. The pages use `textContent`. | Not proved by a test. |
| 12 | **Account and client abuse**: guessed passwords, consent phishing by a client registered with a misleading name. | A1, A5 | 2, 3 | Better Auth's own rate limits. 10-character passwords. The consent page names the client. Client ID Metadata Documents are preferred over open registration. | No email verification. Open dynamic registration is kept for older clients. |

## What step 16 changes, by risk

1. Tokens:
   - an explicit audience, issuer and expiry check of our own, as well as Better Auth's;
   - scopes per tool with clear 401 and 403 answers;
   - no token passthrough.
2. Elicitation confirmations for every destructive or irreversible tool:
   - `requestState` sealed with HMAC and bound to company, user, tool, arguments and a short expiry;
   - a one-time use;
   - a two-call fallback.
3. Every input schema tightened.
4. Authority re-checked in all background work, and service identities named.
5. Outsider text marked as untrusted in tool results and escaped in widgets, with an injection test.
6. Secrets kept out of logs and errors, with rotation written down; per-person rate limits where missing; an audit log of tool calls.
7. A test for each risk, then this file updated with the fix and the test.

## Fixes and tests

Each row is one risk from the table above, the fix, and the tests that prove it. Test names are the `describe` and `it` titles, so they can be found with a search. All tests run in the Workers runtime against a real Postgres database made for each run (`npm test`).

| Rank | Risk | Fix | Tests |
| --- | --- | --- | --- |
| 1 | Prompt injection leads to a write | Outsider text goes out JSON-quoted, with line breaks, control characters and direction overrides removed (`quoted()` in `src/untrusted.ts`), including the customer, city, product and category names in `compare_designs` and the import report. Every string of every tool result and of every `tasks/*` and `events/*` answer then passes `withoutHiddenCharacters()`, which removes what `JSON.stringify` leaves in: zero-width characters, the line and paragraph separators, bidi overrides and isolates, and Unicode TAG characters (hidden ASCII a person never sees). Every result of a tool that carries such text ends with a data notice, including a finished task's result. The tools that could do harm need the person's typed word (row 2). React renders names as text. | `security.test.ts` › "risk 1: outsider text is marked as data and cannot cause a write": the names are quoted and marked; a model that obeys the injected text (including a forged `confirmation_token` inside it) removes no one, and the audit log shows only refused attempts; an injected CSV value cannot start an import. "risk 1: hidden characters never reach the model, even inside rows sent as JSON". |
| 2 | Destructive action with no real human intent | These ask the person to type a word first (`src/confirm.ts`): `remove_member` (REMOVE), `approve_report` (PUBLISH), `bulk_import_orders` (IMPORT), `clear_draft` (CLEAR, bound to the draft's contents, so a line added after the question is never cleared unseen), `add_policy_document` when it replaces a document (REPLACE), and `update_company_playbook` when it overwrites or clears a part another admin saved (REPLACE, bound to the playbook's `updated_at`; filling in an empty part loses nothing and does not ask). Elicitation for clients that declare it; a sealed two-call fallback for the rest. Nothing changes before the answer. A replace is also checked inside the write's own transaction: a document added, or a playbook changed, while the call ran is never overwritten. `add_policy_document` and `update_company_playbook` are annotated destructive. What is not confirmed, and why, is [below](#what-is-not-confirmed-and-why). | `security.test.ts` › "asks before every destructive tool", "asks first, changes nothing, then acts", "asks with a form, then acts on the person's answer", "a DECLINE by doing nothing", "refuses a clear_draft confirmation when the draft CHANGED", "refuses a playbook confirmation when ANOTHER ADMIN changed the playbook", "a policy document added WHILE an add ran is never replaced without the typed word". `reports.test.ts` › "asks the admin to type PUBLISH first, and sends nothing to the run until they do". `server.test.ts` › the annotation matrix. |
| 3 | Cross-tenant access | Unchanged design (company from the token only, forced row-level security, the tenant router, names from verified IDs), plus: every input schema is strict, down to the lines of an order, so a forged `org_id`, `company`, `user_id` or `unit_price` argument is refused instead of ignored; dates must be real calendar days from 2000 on; confirmations are bound to the company; the audit log is under the same row-level security. | See [Tenant isolation](#tenant-isolation) below; `security.test.ts` › "strict inputs reach inside". |
| 4 | Token misuse | Better Auth's `requireMcpAuth` checks signature, issuer, audience (this server's `/mcp`), expiry and `azp`, and now needs `sales:read` (403 `insufficient_scope` otherwise). Our own `checkAccessTokenClaims` (`src/token-claims.ts`) checks the same rules again in this repo, refuses a token that also names another service, and caps a token's life at 24 hours. Each tool needs its scopes (`src/scopes.ts`): `sales:read` or `sales:write`, plus `sales:admin` for an admin tool. The Tasks and Events methods need the same: `sales:write` for `tasks/update`, `tasks/cancel`, `events/subscribe` and `events/unsubscribe`, `sales:read` for the rest (JSON-RPC error -32003, "Forbidden (403)", audited). The token is never sent anywhere. | `security.test.ts` › "risk 4: our own claim check", "risk 4: /mcp with real signed tokens" (real tokens signed with the server's keys: a good one passes; another issuer, another audience, expired and no `azp` get 401; no `sales:read` and a read-only app calling an admin tool get 403), "risk 4: scopes per tool", "risk 4: the Tasks and Events methods need the same scopes as the tools". |
| 5 | Forged or replayed confirmation | The SDK's `createRequestStateCodec`, HMAC-SHA256 with the `CONFIRMATION_KEY` secret, five-minute expiry, bound to company and person. The payload names the tool and a digest of the arguments. A nonce is spent once in the person's `UserState` object, and remembered for twice the token's life, so it is never forgotten while the token could still verify. A missing key fails closed. A `requestState` the SDK refuses before any tool code runs is still written to the audit log (as `tools/call`, refused). | `security.test.ts` › "risk 2 and 5": changed arguments, another tool, expired, another person, **replayed from another company by the same person**, tampered (a well-formed edited payload with its old MAC, a forged MAC, a seal made with another key, junk), reused, wrong word, demoted in between, no key; "keeps a spent nonce for two lifetimes"; and for elicitation: missing state, changed arguments, and tampered, expired, other-person and other-company state refused with -32602 before the tool runs, each with its audit row. |
| 6 | Stale authority in background work | The import consumer re-checks the starter's admin role before each batch; the report Workflow re-checks the starter before saving the draft (new in step 16) and the approver and starter before publishing; the events consumer re-checks membership. Jobs with no person behind them run under named service identities: `outbox-sweep` and `service:imports-dead-letter`, and say so in the audit log. | `reports.test.ts` › "authority at run time" (approver demoted, approver removed, starter removed before publishing, and "removed WHILE the run read the orders: no draft is saved"); `imports.test.ts` (removal and demotion mid-import; "marks the rows of a message that ran out of retries as failed" checks the batches' rows name the person and the dead letter's names `service:imports-dead-letter`); `events.test.ts` › "a failed queue send loses nothing" (the sweep's row names `outbox-sweep`); `security.test.ts` › "demoted in between"; `cross-tenant.test.ts` › "access after removal and demotion". |
| 7 | Secrets or personal data in logs, errors or results | Logs get only an error's class and code (`errorKind()` in `src/safe-log.ts`), never its message. An unexpected exception in a tool, or in a `tasks/*` or `events/*` method, becomes a plain error with the request ID. The confirmation state is signed, not encrypted, so it holds only the tool, a digest, the word and a nonce (the company and person are only an HMAC tag). Rotation is below. | `security.test.ts` › "risk 7: no secrets or personal data in logs", "is signed, not encrypted: it holds IDs and a digest". |
| 8 | Abuse and denial of wallet | Per person: 20 writes and 120 reads a minute (`UserState`), now also for `tasks/*`, `events/*` and the skills methods (a skills list reads the company's playbook from Neon). Both fail closed. A flood of refused calls writes one audit row a minute, not one per call, so the refusals never load Neon; the rest are Worker log lines. | `security.test.ts` › "risk 8: per-person limits", "risk 8 and 9: a flood of refused calls never loads the database"; `user-state.test.ts` (the write limit). |
| 9 | No audit trail | `public.audit_log` (`db/migrations/0016_audit_log.sql`): one row per tool call and per changing `tasks/*` or `events/*` call, plus background batches: person or service, client app, tool, outcome, request ID, time. Never arguments, results or secrets. Calls the SDK refuses before the tool runs (a strict-schema refusal, an unknown tool, a bad `requestState`) get a row too, refused. The Worker's role may insert and read, never update or delete. Forced row-level security. What has no row is [below](#what-the-audit-log-does-not-record). | `security.test.ts` › "risk 9: the audit log", "strict inputs: ... is refused, not ignored, and audited"; `data-matrix.test.ts` (the table is in the matrix and the query check). |
| 10 | SSRF through webhooks | Unchanged from step 15 (HTTPS only, DNS over HTTPS, private ranges refused, no redirects). | `events.test.ts`. The DNS-rebinding gap stays, see [Residual risks](#residual-risks). |
| 11 | Script injection in widgets or pages | React renders every value as text. `npm run build:widgets` (run before every deploy, dev run and test run) fails if a widget source uses an HTML sink: `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `srcdoc`, `eval` or `new Function`. The order form tells the model about a new order with the customer's name quoted and labelled as data, and the total in the company's currency. | `scripts/build-widgets.mjs` (the sink check); `widgets.test.ts` (self-contained widgets); the injection names in `security.test.ts` reach `open_order_form`'s data unchanged, and React escapes them. |
| 12 | Account and client abuse | Unchanged; the consent page now lists the sales scopes the client asks for. | Residual, see below. |

### Tokens: what `requireScopes` checks, and what the role check checks

Two questions are asked on every tool call, and both must say yes:

1. **The scope**: what did the person allow this client app to do for them? It is written into the token at consent time. The MCP SDK's `requireScopes` (attached to every tool as its `scopeChallenge` in `src/server.ts`) compares it with the tool's scopes before the tool runs, and answers HTTP 403 with `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`. The tool wrapper checks the same scopes again, so a transport that skipped the SDK's check still cannot open a tool.
2. **The role**: what may this person do in this company right now? It is read from D1 on every request (`resolveTenant`), and admin tools refuse a member (`adminOnly`). A removal or demotion applies on the next call, even though the token lives for an hour.

A scope never grants a role: a member whose app holds `sales:admin` is still refused. A role never widens a token: an admin whose app holds only `sales:read` cannot write through that app.

### Confirmations: exactly what the bind function puts in

`src/confirm.ts`, `bindValue()`:

```text
stockroom-confirm|org:<orgId>|user:<userId>
```

Both IDs come from the verified token through the tenant context, never from the request. The codec stores only an HMAC tag of this string. The sealed payload is `{ v, tool, args, word, nonce }`, where `args` is a SHA-256 digest of the canonical arguments without the confirmation fields. The codec adds `exp`, five minutes ahead. So the state is refused when it is missing (the form is asked again), changed (MAC), expired, for another person or company (bind tag), for another tool or other arguments (payload), or used before (nonce). The form asks only for the typed word, never a password, token or payment detail.

For two tools the digest also covers what the action would destroy, read by the server, not given by the model: `clear_draft` digests the draft's customer, date and lines, and `update_company_playbook` digests the playbook's `updated_at`. If either changed after the question, the confirmation no longer matches and is refused as "changed".

### What is not confirmed, and why

- **`create_order` and `submit_draft`** add one order and take nothing away. Asking for a typed word on every order would make the order form, and every "order 5 bags of atta for Ali" request, a two-step chore, and people would learn to type the word without reading. Instead: both are annotated as non-destructive writes, so hosts that ask before a write still ask; the order form widget has its own confirm step; each call counts against the 20 writes a minute; every order is in the audit log; and an order names an existing customer and existing products at their list prices, so injected text cannot make up a price.
- **`update_company_settings`** is for admins only, and every field it changes (currency label, fiscal year start, large-order threshold) can be set back with the same tool. Nothing is deleted or sent. It is audited like every tool.

These are judgement calls, recorded here so a reviewer can disagree with them.

### What the audit log does not record

- **A 401**: a request without a valid token has no verified person or company to file the row under. The Worker logs it.
- **An HTTP 403 `insufficient_scope` from the SDK's own `requireScopes`**, which answers before our server code runs. The tool wrapper and the method guard check the same scopes again, and those refusals are audited, so a client that got past the SDK's check is still recorded.
- **The rest of a rate-limit flood**: the first refusal in a minute gets a row, the others a Worker log line with the request ID.
- **A row that failed to write** (Neon down after the action): logged as `audit_failed` with the request ID.

## Tenant isolation

| Attack | How it is stopped | Test |
| --- | --- | --- |
| **Guessed IDs**: another company's report, import, event or order ID, cursor, skill URI or resource URI | Row-level security makes another company's row "no such row"; cursors are signed per company; URIs are resolved inside the caller's company only. | `cross-tenant.test.ts` › "through any tool, with B's names, emails, products and IDs as arguments", "with a guessed cursor", "through resources and prompts", "no guessed skill URI reaches the other company". |
| **Injected company names**: `org_id`, `orgId`, `company`, `tenant_id` or `user_id` slipped into arguments, or a company named in a question | Strict input schemas refuse unknown fields (new in step 16); the company comes only from the token; a confirmation for one company is refused in another. | `cross-tenant.test.ts` › the same two probes, now each run twice: refused with the forged fields, and run without them; `security.test.ts` › "refuses a confirmation REPLAYED FROM ANOTHER COMPANY", "OTHER-COMPANY state". |
| **Shared caches and names**: KV keys, Durable Object names, skill results | Every key and object name is built from the verified company and person (`org:<orgId>:...`); per-company skill results are `cacheScope: "private"`. | `cross-tenant.test.ts` › "through KV", "per-company skills"; `security.test.ts` › "Another person of the same company is not affected" (the rate limit is per person). |
| **Stale authority**: a removed or demoted person, or their background work | Membership and role are read from D1 on every request and right before each consequential background action. | `cross-tenant.test.ts` › "access after removal and demotion"; `reports.test.ts` › "authority at run time"; `security.test.ts` › "refuses a token for a company the person no longer belongs to", "DEMOTED in between". |

## Secrets and how to rotate each

No secret is in the code, the repo, a log line, an error or a tool result. Git ignores `.dev.vars`, `.env.*` and `.env.migrate.deploy`.

**Step 18: every environment has its own.** Staging and production each have their own `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, Neon roles and owner address, generated separately; development's are in `.dev.vars`. Add `--env staging` or `--env production` to every `wrangler secret put` below, and rotate one environment at a time (`ENVIRONMENTS.md`).

| Secret | Where it lives | How to rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret | Generate 32 random bytes, then `npx wrangler secret put BETTER_AUTH_SECRET`. It encrypts the signing keys in D1, so after a change delete the rows of the `jwks` table: new keys are made on the next sign-in. Refresh tokens are stored in D1 and do not depend on the secret, so a client holding one could get a new access token signed with the new keys: delete them too. In one go: `npx wrangler d1 execute learn-mcp-step-18-auth --remote --command 'DELETE FROM "jwks"; DELETE FROM "oauthRefreshToken"; DELETE FROM "oauthAccessToken"; DELETE FROM "session";'`. Every session and token then ends, and people sign in and connect again. |
| `CONFIRMATION_KEY` | Wrangler secret | Generate 32 random bytes, then `npx wrangler secret put CONFIRMATION_KEY`. Confirmations already asked for (at most five minutes old) are refused, and the person is asked again. Nothing else changes. |
| Neon role passwords (`stockroom_app`, `stockroom_enterprise_app`) | Hyperdrive configs; git-ignored `.env.dev` for tests | `npm run db:hyperdrive` sets a new password on the step's Neon branch and updates the Hyperdrive config. |
| Neon owner connection string | Git-ignored `.env.migrate` and `.env.migrate.deploy`, only on the developer's machine | Reset the owner password in the Neon console, then update the two files. |
| Webhook signing secrets | Each company's `CompanyEvents` object, given by the subscriber | The subscriber unsubscribes and subscribes again with a new secret. |
| Cloudflare login and API token | The developer's machine (`wrangler login`) | `npx wrangler logout`, then log in again; revoke tokens in the Cloudflare dashboard. |
| Staging test users' passwords (step 18) | Git-ignored `.env.staging-users`; GitHub secrets for CI | Change the password on staging (sign in, or delete the user and run `npm run staging:setup` again), then update the file and the two GitHub secrets. They open staging only. |
| CI secrets (step 18) | GitHub, **Settings → Secrets and variables → Actions** | Replace the value there; revoke the old Cloudflare token or key at its source. Each job gets only the secrets it uses, and the production job runs only after a person approves it. |

## Residual risks

- **The two-call fallback trusts the client to show the question.** A client without elicitation (Claude and ChatGPT today) receives the confirmation token in the tool result, and a model that was fooled could type the word itself. The fallback still stops a single injected call, a forged token, a replay, another company and changed arguments, and the audit log records every attempt; but only elicitation (the client asks the person in its own form) keeps the model out of the loop. Some hosts also ask the person before they run a tool marked destructive.
- **DNS rebinding** in webhook delivery, between the DNS check and the fetch.
- **Open dynamic client registration** stays for older clients; a client can register with a misleading name. The consent page shows the client and the scopes.
- **No email verification** on sign-up.
- **The audit log is written after the tool.** If the database is down after the action, the row is missing; the failure is logged with the request ID.
