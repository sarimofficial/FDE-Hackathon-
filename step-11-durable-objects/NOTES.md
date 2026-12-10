# Step 11: Per-user state with Durable Objects, my notes

**Live MCP URL:** https://learn-mcp-step-11.nmovie995.workers.dev/mcp

The step 10 server, copied as `learn-mcp-step-11`, now keeps one small piece of state per signed-in person in a **Durable Object**: a draft order that survives between chat messages and between chats, and a counter that limits how many changes one person can make per minute. The Worker keeps nothing in its own memory.

## What was built

| Piece | Where |
| --- | --- |
| Durable Object class `UserState` (SQLite-backed, migration `v1` with `new_sqlite_classes`), bound as `USER_STATE`. One object per person | `src/user-state.ts`, `wrangler.jsonc` |
| Object name is built only from the verified token with the tenant helper: `org:<orgId>:user:<userId>` (`tenantObjectName`). No tool takes a company or user ID as input. The same user ID in two companies is two different objects | `userStateFor` in `src/user-state.ts` |
| Draft in the object's own SQLite table: customer email, date, up to 20 lines (the same product adds up, at most 1000 per line). `add_to_draft` does **not** check the product name or the customer; `submit_draft` does | `UserState.addToDraft` |
| New tools (22 in all): `add_to_draft`, `view_draft` (read-only), `clear_draft`, `submit_draft` | `src/server.ts` |
| `submit_draft` takes a short lock on the draft, then runs the **same order code as `create_order`** (`placeOrder`, extracted from it), writes to Neon through the tenant helpers, and clears the draft **only after the order is saved**. If the order is refused, the draft is kept and the lock is released. A second submit at the same moment is told the draft is busy | `placeOrder`, `UserState.startSubmit` and `releaseSubmit` |
| Rate limit: 20 write calls per minute per person, checked **at the start of every tool that is not read-only** (one wrapper around `registerTool` that looks at `readOnlyHint`, so a new write tool cannot forget it). The count lives in the object's SQLite table and the object runs one call at a time, so the count is exact. If the object cannot be reached the call is refused (fails closed). The error says what happened and when to retry | `writeLimit()` and the wrapper in `src/server.ts`, `UserState.takeWriteSlot` |
| Cleanup alarm: a draft not touched for 24 hours is removed by `alarm()` | `UserState.alarm` |

The rate-limit message, as seen live: `Rate limit: at most 20 changes per minute per person, and that limit is reached. Nothing was changed. Wait 60 second(s), then try again.`

## Deploy (10 Dec 2026)

- **A new Cloudflare account.** My earlier account already had the free plan's 10 Hyperdrive configs, so I used a new account for this step (workers.dev subdomain `nmovie995`). Own resources for step 11: KV namespace `45788f84…`, D1 `learn-mcp-step-11-auth` (`673edd3b…`, 2 migrations), Hyperdrive `learn-mcp-step-11-sales` (`6b256935…`) and `learn-mcp-step-11-enterprise` (`d7365e43…`) with query caching off, Neon branch `step-11`, a new `BETTER_AUTH_SECRET` (generated and piped straight to Wrangler). Version `c522c998`.
- The first deploy failed with code 10063 (no workers.dev subdomain on the new account). I registered the subdomain in the Cloudflare dashboard, changed `BETTER_AUTH_URL` to match, and deployed again.
- Live checks right after the deploy: `/mcp` without a token returns 401 and `/.well-known/oauth-protected-resource/mcp` names the right resource. It took about 90 seconds for the new address to answer.
- Companies (the new D1 has none of the earlier ones, so I created them again, as in step 10): **sarim's company** (shared, `neondb`) and **Sarim Enterprise** (dedicated, `stockroom_enterprise`, created with SQL in D1: an organization, me as admin, and a `tenant` row with `dedicated` and `HYPERDRIVE_ENTERPRISE`). Both seeded (141 orders each) and embedded (3 documents, 16 passages, 10 product descriptions each).
- `npm run embed:deploy` could not read the tenant registry ("Could not read the tenant registry:" with no more detail), so I passed the database by name (`--database neondb`, then `--database stockroom_enterprise`), which the script allows. I did not find out why the registry lookup failed.
- The embeddings were made with the Workers AI token of my **old** account (`.env.ai`, git-ignored), because the new account has no token yet. bge-m3 vectors do not depend on the account.
- Leftovers: the first attempt created step 11 resources (a D1 database, a KV namespace and a Hyperdrive config) in my **old** account. They are unused. I have not deleted them.

## Tests

- New file `test/user-state.test.ts` with **12 tests, all passing**:
  - **Naming and isolation:** the same user ID in two companies is two different objects; two people in one company do not share a draft.
  - **Draft rules:** lines add up and keep the customer and date; a 21st line and a quantity above 1000 are refused and the draft stays as it was; two parallel submits cannot both start.
  - **Rate limit, truly simultaneous:** 30 calls to `takeWriteSlot` started at the same moment let **exactly 20** through; the limit is per person (one person at the limit does not slow another).
  - **Alarm:** a draft untouched for a day is cleared and a fresh one is kept (run with `runInDurableObject` and `runDurableObjectAlarm`).
  - **Through the MCP path:** a draft built over several calls; `submit_draft` with no draft or no customer is refused and the draft is kept; the 21st write call in a minute is refused with the clear error while reading still works; every tool that is not read-only is limited.
- `test/server.test.ts` now expects 22 tools and the annotations of the four new ones.
- **First full run (10 Dec 2026): 242 of 243 passed.** The failure was the old tool-count test (it still said 18 tools). I fixed it and ran that one test again: it passed. **I did not run the whole suite again after the fix** (a full run takes about 24 minutes), so I cannot say "243 of 243 in one run".
- `npm run typecheck` is clean.

## Live test in Claude and with a script (10 Dec 2026)

I have one account, which is an admin of both companies. For this step, **Claude, ChatGPT and my script were all connected to sarim's company** (shared database), so they are the same person and share one Durable Object. I did not test with a second person's login.

### The script (an OAuth client of my own, calling the live `/mcp`)

I wrote a throwaway script outside the repo that registers a loopback client, signs in through the live sign-in page (I chose the company and pressed Allow myself) and calls `/mcp` with the real token. Results:

- `tools/list`: 22 tools, and the draft tools are there.
- `view_draft` at the start: "There is no draft order."
- `add_to_draft` 3 x one product, then 2 x another, each in its own request: the draft grew and `view_draft` showed both lines, so the state is in the object and not in the Worker's memory.
- `submit_draft` with a product name that does not exist ("Atta 10 kg", my mistake; the real name is "Atta Flour 10kg"): "No product named Atta 10 kg was found in your company. Nothing was saved. The draft is kept." The draft was still there afterwards. This is the failure path working by accident.
- **30 simultaneous `add_to_draft` calls: 20 accepted, 10 refused by the rate limit, 0 other errors**, with the refusal text quoted above. `view_draft` (read-only) still worked while the person was limited, and showed 23 x one product (3 from before plus the 20 accepted, which matches). `clear_draft` was refused while limited ("Wait 59 second(s)"), and it worked after I waited 65 seconds. The test draft was then cleared.

### Claude (claude.ai, free plan, Sonnet 5.5), connector `learn-mcp-step-11`

I removed the step 10 connector (the free plan holds one custom connector) and added `https://learn-mcp-step-11.nmovie995.workers.dev/mcp`. Claude's own OAuth client (Client ID Metadata Document) was detected, I chose sarim's company and pressed Allow. Claude ran the tools without showing me a tool approval card in these chats.

1. **Draft over two messages (one chat):** "add 3 x Atta Flour 10kg to my draft order for the customer info@fsdwholesale.example. Do not place the order yet. Then show me my draft." Then, in the next message, "Also add 2 x Sella Rice 10kg to the draft, then show me my draft." Claude showed the draft with both lines and said it had not been placed. It also said that the product name and email are only checked at submit, which is what the code does.
2. **A new chat** (no memory of the first): "show me my draft order. Do not change anything." It showed the same two lines. So the draft lives in the Durable Object, not in the chat.
3. **Submit:** "Submit my draft order now ... then show me my draft again." `submit_draft` answered `Created SO-1142 on 2026-12-10 for Faisalabad Wholesale (Faisalabad): 3 x Atta Flour 10kg at 1650; 2 x Sella Rice 10kg at 3900. Total PKR 12750.` and `view_draft` then said "There is no draft order." **Proof in Neon** (read with the owner connection): sarim's company now has **142 orders** (it had 141 seeded), and the order was saved once.
4. **The rate limit in Claude: not shown.** I asked Claude twice to send 25 `add_to_draft` calls at once. Claude sent them one at a time (7 calls in the first try, 2 in the second), nothing was refused, and it stopped and told me this was not a concurrency test. A person using Claude one call at a time cannot easily reach 20 changes in a minute, so I have **no Claude screenshot of the rate-limit error**. The proof of the limit is the script above, the ChatGPT test below and the tests. Claude cleared the draft at the end, and the order SO-1142 was not touched.

### ChatGPT (Plugins, custom MCP server)

The plugin `learn-mcp-step-11` was added in my ChatGPT ("mrsarim official") with OAuth, connected to **sarim's company**, the same company and person as Claude. Claude ran these prompts for me in the browser pane of Claude Desktop. The first four tries there failed with "Could not send this ChatGPT message" (many of ChatGPT's own requests answered 403); a later try went through. I do not know what changed. A "Reconnect" of the plugin from its settings got stuck on a blank dialog and changed nothing.

1. **Draft over two messages (one chat):** "add 3 x Atta Flour 10kg to my draft order for the customer info@fsdwholesale.example. Do not place it yet. Then show me my draft." ChatGPT showed the draft, "Draft — Not placed". Next message: "Also add 2 x Sella Rice 10kg to the draft ... then show me my draft." The draft showed both lines (3 and 2).
2. **A new chat:** "show me my draft order. Do not change anything." It showed the same two lines, so the draft is in the Durable Object, not in the chat.
3. **Submit:** "Submit my draft order now ... then show me my draft again." ChatGPT showed **SO-1143**, Faisalabad Wholesale, 3 x Atta Flour 10kg at PKR 1,650 and 2 x Sella Rice 10kg at PKR 3,900, total PKR 12,750, and then an empty draft. **Proof in Neon:** sarim's company now has **143 orders** (141 seeded, SO-1142 from Claude, SO-1143 from ChatGPT).
4. **Rate limit:** "call add_to_draft 25 times in parallel, all at once, each adding 1 x Cooking Oil 5L ... quote the exact error text of a failed call, and finally call clear_draft once." ChatGPT's summary said the batch of 25 "was rejected before execution" and that **0** calls ran. Then its `clear_draft` was refused by my server with: `Rate limit: at most 20 changes per minute per person, and that limit is reached. Nothing was changed. Wait 29 second(s), then try again.` That did not fit "0 calls ran", so I asked for `view_draft` (read-only, so not limited). The server returned **20 x Cooking Oil 5L**. So the server let exactly 20 writes through and refused the rest, and **ChatGPT's own summary was wrong**. I trust the server's answer, not the model's summary. After the minute had passed, `clear_draft` returned `{"cleared": true}` and `view_draft` returned `{"draft": null}`.
5. ChatGPT did not ask me to approve any tool call in these chats.

### Screenshots

- `claude.png`: the Claude chat from step 3 above: `submit_draft` creating SO-1142 and the empty draft after it. It is a capture of the real chat in the browser pane, taken by Claude, with nothing edited. It does **not** show the rate-limit error (see 4 above).
- `chatgpt.png`: the ChatGPT chat from step 3 above: the submit prompt, order SO-1143 with its lines and total, and "Draft is now empty".
- `chatgpt-rate-limit.png`: the ChatGPT chat from step 4 above: my server's rate-limit error, ChatGPT's wrong "No add calls succeeded" line, and `view_draft` showing 20 x Cooking Oil 5L.
- Both are captures of the real chats in the browser pane, taken by Claude, with nothing edited. The pane was narrow, so no sidebar with other chats is in them.

## What I did not test

- The 24 hour alarm is tested only with the test helper that runs the alarm. I did not wait a day to see it run on the live Worker.
- I did not look at the Durable Object analytics in the Cloudflare dashboard after the tests (the page showed `UserState` bound to the Worker, with 0 requests before my first call; the numbers lag).
- Two different people in two companies on the live Worker: tested only with the Vitest suite, not live.
- `add_to_draft` accepts a product name that does not exist. This is on purpose (it keeps the draft cheap and the check in one place), but it means a typo shows up only when the draft is submitted.

## Defence video

Step 11 is not a milestone step, so no defence video is needed.

**Commit:** I asked Claude to run the commit and the `step-11-done` tag with my git identity. I review it before it is pushed.

## Reflection

1. Kya seekha: Maine seekha ke MCP ke through draft order create, update, view aur submit kaise karte hain.
2. Kya mushkil tha: Parallel requests test karte waqt rate limit ka issue aaya, jise samajh kar handle kiya.
3. Aage kya seekhunga: Main aage MCP mein error handling, rate limiting aur concurrent requests ko behtar samajhna chahta hoon.
