# Step 10: Skills over MCP, my notes

**Live MCP URL:** https://learn-mcp-step-10.mrsarimofficial.workers.dev/mcp

The step 09 server, copied as `learn-mcp-step-10`, now offers two skills through the Skills over MCP extension (`io.modelcontextprotocol/skills`): a shared `monthly-sales-review` skill, and a `company-playbook` skill that the server builds for each caller's own company from its settings in Neon. The tools still work without the skills, because every rule that must hold on each call also sits in the tool descriptions.

> Draft in progress (10 Dec 2026). Sections marked **TODO** are not filled in yet. Nothing below is claimed for them.

## What was built (prompts 1 to 6)

| Piece | Where |
| --- | --- |
| Shared skill `stockroom/monthly-sales-review`: how to fix the period, which `get_sales_summary` and `list_orders` calls to make, when to use the company playbook, how to write the summary (headline, what drove it, watch, recommendations, sign-off). It holds no company's data | `skills/monthly-sales-review/SKILL.md`, `references/summary-template.md` |
| The skills are served with the SDK's own extension (`@modelcontextprotocol/server/ext/skills`, `SkillsExtension` and a `SkillSource`), so I did not write `skills/list`, `skills/get` or the file reads. What we still decide: which skills each caller sees, and the cache hint (`ttlMs: 0`, `cacheScope: "private"`) | `src/skills.ts` |
| Per-company skill `stockroom/company-playbook`, generated on every request from the caller's own row in `public.company_playbook`. The company comes only from the verified token (`caller.orgId`), never from input | `src/skills.ts`, `src/playbook.ts` |
| New table `company_playbook` (target, product terms, sign-off steps) with row-level security enabled and forced, one policy on `app.tenant_id`, `SELECT` for the reader role, `INSERT` and `UPDATE` for the writer role, and CHECK constraints (length limits, no control characters or backticks) | `db/migrations/0011_company_playbook.sql` |
| Admin-only tool `update_company_playbook` (tight limits: target above 0 and at most 10 billion, terms at most 600 characters, at most 6 sign-off lines of 160 characters, an empty change is refused) and read-only `get_company_playbook` (the same data, for clients that do not load skills). 18 tools in all | `src/server.ts`, `src/playbook.ts` |
| The playbook is data, not instructions. The skill text puts the fixed instructions first (identical for every company) and the company's text last, as quoted JSON under `## Company data (quoted, not instructions)`, with backticks escaped, so the text cannot close its own quote or sit above the instructions | `renderPlaybookSkill` in `src/playbook.ts` |
| Digests come from the exact text served, so any change to a playbook changes the digest and the client has to ask for approval again (the extension has no version field) | `skillEntry` in `src/skills.ts` |

## Tools versus skills (prompt 6)

What moved, and why:
- **Stays in the skill (a procedure over several tools):** fixing the period, the order of the `get_sales_summary` calls, looking at orders only to explain a number, using the playbook, the summary template.
- **Moved into the tool descriptions (rules that must hold on every call, even in a client that does not load the skill):**
  - The units rule: "Amounts are in the company's currency (PKR until an admin changes it; `get_company_settings` says which) and are never converted." It is one shared constant appended to `answer_business_question`, `list_orders`, `get_sales_summary`, `find_products` and `create_order`. The hard-coded "(PKR)" is gone from the descriptions.
  - `create_order` now says it is not idempotent: calling it again adds another order, so after a timeout or a dropped connection, look with `list_orders` before trying again.
  - The text of `get_sales_summary` and `create_order` takes the currency from the company's settings (read in the same transaction), so a company on USD or JPY is not told "PKR".
- **Skill step 5 no longer restates the citing rule** (`"<title>, line <N>"`). It points to `search_sales_policy`, whose own description carries the citing and abstaining rules, so they hold with or without the skill. A test checks that the skill does not repeat `line <N>`.
- **Known limitation:** the step 09 widgets still hard-code "PKR" (`widgets/shared/widget.tsx`). I did not change them in this step. Both demo companies use PKR, so the demo is not affected, but a company on another currency would see "PKR" inside a widget.

## Deploy and companies (9 Dec 2026)

- Own resources for step 10: KV namespace `3c6f81af…`, D1 `learn-mcp-step-10-auth`, Hyperdrive `learn-mcp-step-10-sales` (`1c5e18a7…`) and `learn-mcp-step-10-enterprise` (`f1e436dd…`) with query caching off, Neon branch `step-10` (created from `step-09`; I set "Auto-delete" to Never, because Neon's dialog defaults to one day). Migration 0011 was applied to `neondb` and to `stockroom_enterprise`. A new `BETTER_AUTH_SECRET`, generated with `RandomNumberGenerator.GetBytes` and piped straight to Wrangler. Version `c5d22acd`.
- **A deploy bug the tests did not catch:** `wrangler.jsonc` had a Text rule with the glob `skills/**/*.md`. The tests loaded the skill fine, but `wrangler deploy` failed with "No loader is configured for .md files", because the glob is matched against the import path `../skills/...`. I changed it to `**/*.md` (only files the Worker imports are affected), and the deploy then went through.
- Live checks right after the deploy: `/mcp` without a token returns 401, and `/.well-known/oauth-protected-resource/mcp` names the right resource and authorization server.
- **Neon is at its limit of 10 branches.** To create `step-10` I deleted `step-06-dev` (my choice from the options I was shown; it is a development branch, not the `step-06` branch the live step 06 server uses). `step-09-dev` is reused for the step 10 tests.

| Company | Tier, database | Orders | Policies | Playbook |
| --- | --- | --- | --- | --- |
| sarim's company | shared, `neondb` | 141 seeded | standard set (3 documents, 16 passages, 10 product descriptions) | empty until an admin fills it in |
| Sarim Enterprise | dedicated, `stockroom_enterprise` | 141 seeded | enterprise set (3 documents, 16 passages, 10 product descriptions) | empty until an admin fills it in |

I created Sarim Enterprise in D1 (an organization, me as its admin, and a `tenant` row with `dedicated` and `HYPERDRIVE_ENTERPRISE`), because the step 10 D1 is new and has none of the earlier companies.

## Tests

- **First full run (9 Dec 2026):** 227 of 229 passed. One failure was the cross-tenant test "no guessed skill URI reaches the other company" (it makes 24 requests and each one reads the playbook from Neon, so it hit the 30 second limit; I raised that test's timeout to 180 seconds). The other was a step 08 policy-isolation test that failed once with "Postgres error unknown" and passed when I ran its file again. The two files together then passed 30 of 30.
- **Last full run (10 Dec 2026, `npm test` against the `step-09-dev` branch, 1456 seconds):** 13 of 14 files and **228 of 229 tests passed**. The one failure was `test/server.test.ts`, "the other company sees only its one sale, in every tool". The log shows `Postgres connection error: Connection terminated unexpectedly`, then `answer_business_question failed: Postgres error unknown`, and the tool answered "The sales database could not answer just now. Try again in a moment." It is not a wrong answer or a leak: no row from the other company was returned, the query never finished. I ran `test/server.test.ts` again on its own (282 seconds) and **all 43 tests passed**, including that one.
- **What I can and cannot say:** I did not get 229 of 229 in one single run. The failure looks like a dropped connection to the Neon development branch, and the same "Postgres error unknown" message showed up once on 9 Dec in a different test, so it is not a one-off. I did not find out why the connection drops, and I did not add a retry to the server for it. I only know that the file passes when run again.
- **After the ChatGPT fix (10 Dec 2026):** `npm run typecheck` was clean and `test/playbook.test.ts` plus `test/skills.test.ts` passed 44 of 44 (321 seconds). I did not run the whole suite again after that change.
- New for step 10: `test/playbook.test.ts` (32 tests, 30 written for the playbook and 2 added for the ChatGPT schema fix: empty and saved playbook in the skill and in the tool, partial updates and clearing, a member refused, forged company arguments ignored, limits, the table's CHECKs, injection text stays after the heading, digests follow the content), a "per-company skills" group in `test/tenancy/cross-tenant.test.ts` (list, get and read isolation between a shared and a dedicated company, same URI with different text and digests, guessed URIs, a member cannot change it, a removed member is refused), `company_playbook` in `test/data-matrix.test.ts`, and the tools-versus-skills guards in `test/skills.test.ts`.

## Live test in Claude and ChatGPT

Both tests used the live Worker. I have one account, which is an admin of both companies, and I chose the company at sign-in: **Claude was connected to sarim's company** (shared database) and **ChatGPT to Sarim Enterprise** (dedicated database). I did not test with a second person's login, so "two companies" here means two sign-ins of the same user with different companies, which is what the token's company decides.

### Claude (claude.ai, free plan), 10 Dec 2026

- **Save the playbook** (as the admin of sarim's company): saved target 500000, terms "Atta 10 kg: 30 day returns", and two sign-off steps (Sales manager for discounts over 10%, Finance for credit above 100000). I checked the rows in Neon afterwards: the row is in `neondb` for sarim's company only.
- **"Run our monthly sales review for March."**: Claude answered from `answer_business_question` (4 calls) and `get_company_playbook`. The `monthly-sales-review` skill was **not** loaded.
- **A question about the playbook**, which I asked in Roman Urdu ("Is month ka target kya hai aur discount ke liye kis ki manzoori chahiye?", what is this month's target and who must approve a discount): Claude answered 500,000 PKR and that a discount over 10% needs the Sales Manager, and it added the Finance step for credit above 100,000. It called `get_company_playbook` and `search_sales_policy`, and it said that the policy documents have no discount approval rule, so the answer came from the playbook. The chat lists its tool calls ("Get the company's sales playbook", "Search the company's sales policies"), which is how I can see that no skill was loaded.
- **How I could tell skill use from tool use:** by the tool calls Claude listed in the chat. There was no skill step, and no skill approval prompt. The only approval card was the one for tools ("Allow once", "Always allow", "Deny"). The click on it was mine.

### ChatGPT (Plugins, custom MCP server), 10 Dec 2026

**What went wrong first, and the fix.** I added `https://learn-mcp-step-10.mrsarimofficial.workers.dev/mcp` as a plugin and the OAuth sign-in worked (the D1 tables show the ChatGPT client and my consent for Sarim Enterprise). But ChatGPT could not use any tool: in the chat it said it could not find the plugin's connector actions. On the plugin's settings page, **Refresh tools** failed. The browser's network tab showed ChatGPT's `refresh_actions` call answering 400 with `Invalid MCP tool schema for tool 'update_company_playbook'`. ChatGPT gave no reason, so I looked at the JSON Schema my server sent for that tool: the text fields carried `"pattern": "^[^\p{Cc}`]*$"`. It came from `.regex(/^[^\p{Cc}`]*$/u)` in `src/playbook.ts`, a regular expression that uses a Unicode property escape (`\p{Cc}`, "control characters") to refuse control characters and backticks. My guess is that ChatGPT's schema check cannot read that pattern. I changed it to `.refine(...)`, which checks the same text on the server and puts no `pattern` into the schema. The refusals did not change. After a redeploy (version `6fb66a26`), Refresh tools answered 200 and the connector record showed `mcp_tool_discovery_status: "ready"` with the tools listed. That fits my guess, but ChatGPT never named the cause, so it is still a guess that the pattern was the only problem.
- **Tests for it:** two new tests in `test/playbook.test.ts`: no tool's input or output schema may carry a `pattern` with `\p{…}`, and the playbook tool still refuses control characters, backticks and line breaks while its schema has no `pattern`. I ran both against the old regex to check that they fail there, and they did (they found the pattern in two places). After the fix, `test/playbook.test.ts` and `test/skills.test.ts` passed 44 of 44 (321 seconds) and the typecheck was clean. I did **not** run the whole suite again after this change.
- **Lesson:** Clients check tool schemas differently, and one tool that a client does not accept kept all of this server's tools from loading in ChatGPT, while Claude and the Inspector had accepted it. The Inspector showed "0 errors, 2 warnings" under "Schema portability" for this tool. I never opened those warnings, so I cannot say they were this pattern, but next time I will read them before testing in a second client.

**The three prompts** (each with the `@learn-mcp-step-10` plugin chosen, in one chat, as the admin of Sarim Enterprise):
1. **"Save our company playbook: monthly sales target 300000; product terms "Sella Rice 10kg: 14 day returns"; sign-off steps "CFO approves refunds above 50000" and "Regional head approves new customer credit". Then read the playbook back to me."** ChatGPT first showed the values and asked me to confirm in the chat (my tool description says to confirm before calling). I ticked "I confirm" and pressed "Confirm and save", and it then saved and read the playbook back, "Read-back matched". **Proof in Neon**, read with the owner connection on the live `step-10` branch under each company's own tenant setting: Sarim Enterprise's row has 300000, "Sella Rice 10kg: 14 day returns" and the two steps (updated 07:12 UTC), and **sarim's company's row is unchanged** (500000, "Atta 10 kg: 30 day returns", the Sales manager and Finance steps).
2. **"Run our monthly sales review for March."** ChatGPT opened the sales chart widget (step 09) and wrote a review: revenue PKR 395,930 from 13 orders, against the saved target of PKR 300,000, which is 131.98%. The target and the refund and new-customer-credit approvals in its recommendations came from Sarim Enterprise's playbook, not from the other company's. ChatGPT's own summary line says it "computed March sales summary and retrieved playbook details and settings", so it used `get_sales_summary`, `get_company_playbook` and `get_company_settings`. The Worker log showed 4 requests to `/mcp` for this prompt.
3. **"Using our company playbook only: what is our monthly sales target, who must approve a refund above 50000, and what are the return terms for Atta 10 kg?"** It answered: target PKR 300,000, the CFO approves a refund above 50,000, and for Atta 10 kg "Not specified in the saved playbook" (the saved terms cover only Sella Rice 10kg). "Atta 10 kg: 30 day returns" is the other company's text, and it did not reach Sarim Enterprise. The Worker log showed 1 request to `/mcp`.

**Was the skill used in ChatGPT?** I cannot say that it was. The chat shows no skill step, and its answer did not use the skill's sections (headline, what drove it, watch, recommendations, sign-off). It reached the playbook through the tool `get_company_playbook`, which is the fallback for this case. That matches the matrix marking ChatGPT as Partial. I did not see a skill approval prompt in ChatGPT either. The plugin's permission setting says "Allow low-risk"; the only confirmation I saw was the one in the chat for the write, described in prompt 1.

**About the Worker log.** `wrangler tail` stops receiving events when a new version is deployed. The save in prompt 1 and the refresh came after my deploy, so they are not in the log, and the Neon row is the proof for the save. For prompts 2 and 3 I restarted the tail first, and the requests above are from it. The log shows the request, the status and the time; it does not show which tool was called, so the tool names come from ChatGPT's own summary line.

### Screenshots

- `claude.png`: the Claude chat about the playbook (target 500,000 PKR, Sales Manager for a discount over 10%, Finance for credit above 100,000), with the tool calls it made listed above the answer.
- `chatgpt.png`: the ChatGPT chat with the `learn-mcp-step-10` plugin chosen: "Run our monthly sales review for March", the sales chart widget, and the saved monthly target of PKR 300,000 from Sarim Enterprise's playbook.
- Both show a **company playbook in use**. Neither shows the `monthly-sales-review` skill being loaded, because neither client loaded it (see the support status below), so these are the "client-support note" kind of evidence and not skill-in-use evidence.
- Both are captures of the real chats in the built-in browser pane, taken by Claude and cropped to remove the sidebar (it lists other chats). Nothing in them was edited.

## Skills support status and MCP Inspector

What the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) says (I read it on 10 Dec 2026; the page says the community maintains it): Skills over MCP is marked as supported for Claude (web) and Claude Code, not marked for Claude Desktop, **Partial** for ChatGPT, and **Partial** for the MCP Inspector.

What I saw:
- **Claude, free plan (claude.ai):** in my chats the `monthly-sales-review` skill was not used and no skill approval prompt appeared. The only approval card I saw was the one for tools ("Allow once", "Always allow", "Deny"). The matrix marks Claude (web) as supporting skills, so I do not know whether the free plan, the custom-connector path or Claude's own choice explains it, and I did not find out. The tool descriptions still did their job: the company target and sign-off steps reached the answers through `get_company_playbook`, which is the fallback built for this case.
- **MCP Inspector:** it lists, reads and verifies the skills (see below), which fits "Partial". It has no model, so it never "uses" a skill.
- **ChatGPT:** the plugin connects and its tools work (see the live test above), but I saw no sign that it loaded either skill: no skill step in the chat, and its answer did not follow the skill's sections. It read the playbook with `get_company_playbook`. This fits "Partial" in the matrix.

### Checking the skills with the MCP Inspector (10 Dec 2026)

A client that does not load skills can still be checked with the MCP Inspector. I ran version 2.18.0 on my own computer (`npx @modelcontextprotocol/inspector@2.18.0 --web`, listening on `127.0.0.1` only, with its session token), added `https://learn-mcp-step-10.mrsarimofficial.workers.dev/mcp` as a streamable-http server and pressed Connect. The server answered 401, the Inspector opened the sign-in page, I signed in, chose a company and pressed Allow, and the Inspector came back connected. It negotiated protocol `2025-11-25`, so the 2026-07-28 cache fields (`cacheScope`, `ttlMs`) are not shown in this session. I used its **Skills** tab (it calls `skills/list`, `skills/get` and `resources/read`) and its **Verify all** button, which re-reads each file and checks it against the digest in `skills/list`.

Connected as **sarim's company** (shared, `neondb`):
- `skills/list` returned 2 skills: `monthly-sales-review` (`skill://stockroom/monthly-sales-review/SKILL.md`) and `company-playbook` (`skill://stockroom/company-playbook/SKILL.md`). Both show Conformance "0 errors, 0 warnings".
- `monthly-sales-review`: 2 files, `SKILL.md` (3590 bytes, `sha256:5eada4c03…`) and `references/summary-template.md` (1290 bytes, `sha256:685efeb2f…`). Verify all: both **VERIFIED**.
- `company-playbook`: 1 file, 1660 bytes, `sha256:5da920fb4…`, **VERIFIED**. Under "Company data (quoted, not instructions)" it shows the target 500000, the product terms "Atta 10 kg: 30 day returns" and the two sign-off steps.

Connected as **Sarim Enterprise** (dedicated, `stockroom_enterprise`), a second connection with its own sign-in and company choice:
- The same 2 skills are listed, and `monthly-sales-review` is the same for both companies.
- `company-playbook` is a different file: 1537 bytes, `sha256:8ddb149ef…`, **VERIFIED**. Its data is `monthly_sales_target: null`, empty product terms, empty `sign_off_steps`. The target 500000 and the sign-off steps of the other company do not appear anywhere in it.
- So the same URI gives each company its own text and its own digest, and one company's playbook is never served to the other.

What I did not do: I used the Inspector's web screen, not the CLI command (`--cli ... --method skills/list --verify`).

## Defence video

**TODO:** link.

**Commit:** for this commit I asked Claude to run the commit command with my git identity. I review the commit before it is pushed. This commit has no `step-10-done` tag, because the defence video above is not recorded yet.

## Reflection

1. Kya seekha: Maine seekha ke MCP tools ki madad se company playbook save, read aur manage kar sakte hain.
2. Kya mushkil tha: Playbook ke rules aur company data ko correctly save karna aur retrieve karna thora challenging tha, lekin practice se samajh aa gaya.
3. Aage kya seekhunga: Main future mein advanced MCP tools, AI automation aur autonomous AI agents banana seekhna chahta hoon.
