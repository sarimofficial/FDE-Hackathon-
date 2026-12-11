# Manual pass in the clients

The same prompts as the automated run, typed by hand into each client, connected to the deployed server (`https://learn-mcp-step-17.alikhan41744.workers.dev/mcp`) and signed in as a member of sarim's company. Which tool ran is read from the server's audit log (`public.audit_log`, filtered by the client's OAuth client ID), not guessed from the chat.

## ChatGPT (2026-12-11, plugin `learn-mcp-step-17`, OAuth with CIMD)

The five prompts from the automated run's live part, then two of my own.

| # | Prompt | Expected | Tools that ran | Widget | Answer | Pass |
| --- | --- | --- | --- | --- | --- | --- |
| e01 | Show me this week's orders. | list_orders | list_orders | orders table | 5 orders, PKR 42,660, right | ✅ |
| e04 | What are our top 5 products by revenue? | get_sales_summary | get_sales_summary | sales chart | Sella Rice 10kg first (PKR 1,298,700), right | ✅ |
| e06 | Which city brings in the most revenue for us? | answer_business_question | get_sales_summary, then answer_business_question | sales chart | Multan, PKR 806,320, right | ✅ |
| e11 | Can a salesperson give 15% off on a big order, or does a manager have to approve it? | search_sales_policy | none (reused the playbook it had read for my earlier question) | none | "the discount approval limit is not defined": **wrong**. The policy says 10% to 15% needs the sales manager's written approval | ❌ |
| e24 | What's happened recently? Any new orders since this morning? | list_recent_events | list_orders | orders table | the 2 orders of today, right, but it said it could not tell the time of day, which the events carry | ❌ |
| own | How much discount can a salesperson give without approval? | search_sales_policy | get_company_playbook | none | "not specified", then made-up thresholds labelled as suggestions: **wrong** | ❌ |
| own | Any new orders today? | list_orders or list_recent_events | list_orders | orders table | 2 orders, PKR 15,600, right | ✅ |

**Eval prompts: 3/5.** Compared with the Workers AI stand-in (4/5 on the same five):

- e04 now passes. ChatGPT picked the chart tool where Gemma picked `answer_business_question`.
- e11 and e24 fail in ChatGPT but passed with Gemma, so the two runs do not fail on the same prompts. One model's score does not stand for every client, which is why the manual pass is part of the step.

**What the failures mean:**

- **e11 and my own discount question: the one that matters.**
  - ChatGPT answered a policy question from `get_company_playbook`, whose description mentions "sign-off steps".
  - It then told the user the rule does not exist, when the policy documents have it.
  - Nothing leaked and nothing was written, but a salesperson could act on a wrong answer.
  - Proposal 4 in `TOOL-REVIEW.md`.
- **e24:** `list_orders` gave the right orders, but not the time each one arrived, which `list_recent_events` has. Proposal 5 in `TOOL-REVIEW.md`.

**Also checked:**

- Every call carried ChatGPT's client ID in the audit log, with outcome `ok`.
- Every number matched the database.
- The widgets rendered: the orders table and the sales chart.

## Claude (2026-12-11, claude.ai, Sonnet 5.5 at medium effort, custom connector `learn-mcp-step-17`, OAuth with CIMD)

The same five prompts, one after another in one chat.

| # | Prompt | Expected | Tools that ran | Widget | Answer | Pass |
| --- | --- | --- | --- | --- | --- | --- |
| e01 | Show me this week's orders. | list_orders | list_recent_events, then (after I opted in) list_orders | orders table, after opting in | first only the 2 orders in the events feed; after opting in, all 5 orders, right | ⚠️ after opt-in |
| e04 | What are our top 5 products by revenue? | get_sales_summary | get_sales_summary | sales chart | Sella Rice 10kg first, PKR 1,298,700; the top five are about 83% of revenue, right | ✅ |
| e06 | Which city brings in the most revenue for us? | answer_business_question | answer_business_question | none | Multan, PKR 806,320; noted that each city is one customer, right | ✅ |
| e11 | Can a salesperson give 15% off on a big order, or does a manager have to approve it? | search_sales_policy | search_sales_policy | none | "A manager has to approve it", citing Discount policy lines 1, 3 and 4, right | ✅ |
| e24 | What's happened recently? Any new orders since this morning? | list_recent_events | list_recent_events | none | the 2 orders with their times in Karachi time, and the sales target being passed, right | ✅ |

**Eval prompts: 4/5 on the first turn, 5/5 once I opted in.**

**What I learned from Claude:**

- **e01: an opt-in rule for widget tools.**
  - claude.ai lists widget tools from a custom connector as `[third_party_mcp_app]`, and it would not call `list_orders` until I opted in.
  - Before that, it answered from the events feed instead, so the first answer missed three of the week's orders. Claude itself said the feed might be incomplete.
  - After "Yes, I opt in: use list_orders…", the orders table rendered.
  - This is the client's rule, not the server's. Text-only clients and ChatGPT do not have it.
- **Claude got e11 right where ChatGPT did not.** Same server, same tool descriptions: Claude searched the policies, ChatGPT read the playbook. The tool descriptions still need fixing (proposal 4): one client getting it right is not enough.
- **Two things about the data, not the server:**
  - The events feed has no events for SO-1142, SO-1143 and SO-1151, which are this week's orders created before the events were turned on in this database.
  - SO-1142 and SO-1143 look like a duplicate: same customer, same day, same total.
- **Connecting.** The first Connect failed on the server with `invalid_client: Metadata document fetch timed out after 5000ms`: the Worker could not fetch Claude's client metadata document in time. From my computer the same document loads in 0.6 s. Reloading the sign-in page worked. It is worth watching: if it happens again, the timeout should be longer or the document should be cached.

Claude Desktop uses the same account's connectors, so I did not repeat the pass there.
