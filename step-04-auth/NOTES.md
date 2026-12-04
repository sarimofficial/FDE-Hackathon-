# Step 04: Authorization with Better Auth and D1, my notes

**Live MCP URL:** https://learn-mcp-step-04.mrsarimofficial.workers.dev/mcp

The step 03 notes server, now behind sign-in. Each person signs in with email and password, belongs to a company (tenant) with a role (`admin` or `member`), and sees only their own notes. Copied from step 03 as `learn-mcp-step-04`, with its own KV namespace (`learn-mcp-step-04-notes`) and its own D1 database for auth (`learn-mcp-step-04-auth`).

## How signing in works

1. Claude or ChatGPT calls `/mcp` with no token. The server answers **401** with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
2. The client reads that document: the resource is `/mcp`, and the authorization server is Better Auth at `/api/auth` on the same Worker. Its metadata (`/.well-known/oauth-authorization-server/api/auth`) says Client ID Metadata Documents are supported, with Dynamic Client Registration as the fallback.
3. The client identifies itself, then opens the sign-in page: **/sign-in** (sign in or create an account), **/select-company** (pick the company this connection acts for), **/consent** (allow or deny).
4. The client gets an access token (a JWT) for `/mcp` and sends it on every request.

| Piece | What it does |
| --- | --- |
| `jwt()` | Signs access tokens; public keys at `/api/auth/jwks` |
| `mcp()` from `@better-auth/mcp` | The OAuth 2.1 server. Tokens are bound to `/mcp` (audience). Serves the protected-resource metadata. Built on `oauthProvider()`, so that is not added separately |
| `cimd()` from `@better-auth/cimd` | Client ID Metadata Documents (profile `mcp-2026-07-28`): a client's ID is a URL to its own description. Fetched by my own Workers fetcher (`src/cimd-fetch.ts`), because Better Auth's fetcher is Node-only |
| DCR | `allowDynamicClientRegistration` with open registration: the fallback the 2026-07-28 spec still allows |
| `organization()` | Companies, members and roles. A new account gets a personal company with the user as `admin` |
| `postLogin` + `customAccessTokenClaims` | The company picked on /select-company goes into the token as `org_id`, after checking the user is still a member |
| `requireMcpAuth` | Guards `/mcp`: checks the token's signature, issuer, audience and expiry |

## Who is calling, inside the tools

After the token check, `src/index.ts` reads the user (`sub`) and company (`org_id`) **from the verified token**, then looks up the role in D1's `member` table **on every request**. No tool takes a user or company ID as input. The caller reaches the tools through the MCP SDK's `authInfo`.

- **Notes are per user:** every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and every list uses that prefix, so the tools, the `note://` resources and the prompt only ever see the caller's own notes.
- **`list_company_members` is admin only:** a member gets `Forbidden (403): only company admins can list members.` An admin sees only their own company's members.
- **Removal applies at once:** if someone is removed from the company, their existing token gets 403 on the next call, because the role is looked up each time.

## Things I found while building

- **Better Auth must start inside a request.** It reads D1 while starting, and a Worker may not do I/O in global scope, so `auth` is created on the first request and then reused.
- **The company check must not use the session cookie.** On the sign-in request itself the browser does not have the new cookie yet, so asking Better Auth for "my companies" failed with Unauthorized. It now reads the user's companies from D1 by user ID.
- **The schema comes from the CLI.** `npm run auth:generate` runs `auth generate` with `auth.config.ts` (the same plugins on an in-memory SQLite database) and writes `migrations/0001_better_auth.sql`, applied with `wrangler d1 migrations apply`.

## Known limits

- **Open sign-up.** Anyone with the URL can create an account; there is no email verification (no email service yet). Each new account only sees its own company and notes.
- **Change notices are not per company.** `notifications/resources/list_changed` goes to every listener on the same copy of the Worker. It carries no note data, only "something changed".
- **One company per new account.** Joining someone else's company needs invitations, which this step does not build.

## Run, test and deploy

```powershell
npm install
copy .dev.vars.example .dev.vars   # then put your own random BETTER_AUTH_SECRET in it
npm run db:migrate:local
npm run typecheck
npm test
npm run dev                         # http://localhost:8787/mcp
npm run db:migrate:remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Evidence (3 Dec 2026)

| Check | Result |
| --- | --- |
| `tsc` | Passed, exit 0 |
| `npm test` | 22 of 22 passed: notes tools; KV key carries company and user; another user in the same company cannot read, list, attach or delete my note; the same user in another company does not see the first company's notes; admin lists only their company's members; a member gets the 403 error; resources and prompt; `/mcp` without a token or with a fake token gets 401 with `resource_metadata`; discovery documents (CIMD supported, DCR endpoint, S256); a new account gets a personal company as admin; sign-in page sends a strict CSP; the CIMD fetcher refuses 301, 302, 303, 307 and 308, passes 304 and 200, asks fetch not to follow redirects, and refuses http, IP addresses, localhost and credentials |
| Local OAuth flow | A script acting as an MCP client against `npm run dev`: 401, discovery, registration, sign-up, company picker, consent, code, token (audience `/mcp`, claim `org_id`), then `tools/list`, `create_note`, `list_company_members` as admin and `delete_note`. After removing the user from the company in D1, **the same token got 403** |
| Deploy | Remote D1 migration applied; `BETTER_AUTH_SECRET` set with `wrangler secret put` (generated and piped straight in, never shown); `learn-mcp-step-04` version `d0a7a7a5-acad-417b-9c4d-888cd5ff22c7` |
| Live `/mcp` | The same script against the live URL: every step passed. Its test account, company and client were then deleted from the live D1. Steps 01, 02 and 03 still answer 200 |
| Claude | Removed the step 03 connector (Claude Free allows one) and added `learn-mcp-step-04`. Claude detected **Sign in now** and picked **"Use Claude's published identity" (CIMD)** by itself; its client ID is `https://claude.ai/oauth/mcp-oauth-client-metadata`, fetched by my Workers fetcher. It opened my /sign-in page (`claude-sign-in.png`), where I created my account, my personal company was picked automatically, and I clicked Allow. In a new chat I asked it to save a Karachi Foods note tagged pricing, show all my notes and list my company's members. After I approved the tools it saved the note, showed it as my only note, and `list_company_members` listed me as `admin` (`claude.png`, email covered) |
| ChatGPT | Added as a custom MCP server with **OAuth**. Its advanced settings chose **Client Identifier Metadata Document** as the registration method by itself; its client ID is `https://chatgpt.com/oauth/client.json`. Because the same browser was already signed in, it went straight to the Allow page, and I clicked Allow. With `@learn-mcp-step-04` I asked for all my notes, a new Lahore Traders note tagged samples, and my company's members: it showed the Karachi Foods note I had saved from Claude (same user, same company) plus the new one, and listed me as Admin (`chatgpt.png`). **Both clients used CIMD, so the DCR fallback was not needed**: the live D1 has exactly two OAuth clients, the Claude and ChatGPT metadata URLs |
| Defence video | https://youtu.be/Nsrvr2-pqhk (unlisted YouTube, "Step 04 Defence Video FDE-Hackathon") |

**Commit:** for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

## Reflection

- **What I learned:** I learned how authentication works in an MCP server, how users sign in with email and password, and how the company ID is securely stored inside the token. I also learned how tenant isolation ensures that each user can only access their own company's notes.
- **What was hard and how I got past it:** The challenging part was understanding how authentication, user identity, and company-based access control work together. I overcame this by following the code step by step, understanding token verification, and reviewing how note keys are scoped using the company and user IDs.
- **What I will learn next on my own:** I will learn more about CIMD, OAuth security, token validation, and how to build secure multi-tenant MCP servers with better authentication and authorization.
