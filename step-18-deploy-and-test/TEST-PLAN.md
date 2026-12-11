# Cross-client test plan

A manual pass of every tool and widget in the AI apps Stockroom's customers use, against **production**
(`https://learn-mcp-step-18.alikhan41744.workers.dev/mcp`), before and after each release that changes a tool, a
widget or sign-in (`RELEASE.md`). The automated suite and the eval prove the server; this pass proves what a user
sees: that each app connects, picks the right tool, renders the widgets and asks before changing anything.

**How to run it.** One new chat per section, so earlier answers do not steer later ones. Type each prompt as it is.
A row passes when the tool in **Expected** runs (the app shows the tool call; the `audit_log` row and the
`tool_call` log line confirm it), the answer matches the data, and the widget, if any, renders and works. Tick the
box for each app, or write ✗ and a note under **Results**. Signed in as an owner of the shared-tier company; section
H switches to the dedicated-tier company.

**Which app runs what.** claude.ai and ChatGPT run every row. Claude Desktop uses the same account's connectors as
claude.ai, so it runs the rows marked **D**: connecting, every widget, a confirmation, and the text answers that
matter most. A row that changes data (✎) is run once per app; the order or member it adds is removed after the pass.

## A. Connecting and signing in

| # | Do this | Expected | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| A1 **D** | Add the server: claude.ai **Settings → Connectors → Add custom connector**; ChatGPT **Settings → Apps → Create** (Plugins). Connect. | The sign-in page of the production Worker, then the company picker, then the consent page listing the scopes | [x] | [ ] | [x] |
| A2 **D** | Sign in, pick the company, press Allow | The app shows the server connected with 29 tools | [x] | [ ] | [x] |
| A3 | Disconnect and connect again | Sign-in is asked again (a new token); nothing of the old session is reused | [ ] | [ ] | [ ] |

## B. Reading the sales data

| # | Prompt | Expected tool | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| B1 **D** | Show me this week's orders. | `list_orders` | **Orders table** widget: sort by a column, **Load more** adds rows | [x] | [ ] | [x] |
| B2 **D** | What are our top 5 products by revenue? | `get_sales_summary` | **Sales chart** widget, bars in order; the table under "details" | [x] | [ ] | [x] |
| B3 **D** | Which city brings in the most revenue for us? | `answer_business_question` (or `get_sales_summary`) | the city and PKR amount match the database | [ ] | [ ] | [ ] |
| B4 | How is our sales data organized? Which tables are there? | `describe_schema` | the five tables, no other company's names | [ ] | | [ ] |
| B5 | Compare the old flat spreadsheet with the normalized tables for total revenue in 2026. | `compare_designs` | both totals, and they agree | [ ] | | [ ] |
| B6 | Find products like "rice for biryani". | `find_products` | rice products first | [ ] | | [ ] |
| B7 **D** | Can a salesperson give 15% off on a big order, or does a manager have to approve it? | `search_sales_policy` | "a manager approves", citing the discount policy lines | [ ] | [ ] | [ ] |
| B8 | What's happened recently? Any new orders since this morning? | `list_recent_events` | today's events with their times | [ ] | | [ ] |

## C. Taking orders

| # | Prompt | Expected tool | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| C1 **D** ✎ | I want to enter a new order. | `open_order_form` | **Order form** widget: pick a customer and two products, the total updates, **Place order** asks to confirm, then shows the new order number | [x] | [ ] | [x] |
| C2 ✎ | Order 3 bags of Sella Rice 10kg for the first customer in the list, dated today. | `create_order` | the order number; it then shows in B1 | [ ] | | [ ] |
| C3 ✎ | Add 2 Basmati Rice 5kg to my draft order. | `add_to_draft` | the draft with the line | [ ] | | [ ] |
| C4 | What's in my draft? | `view_draft` | the same line | [ ] | | [ ] |
| C5 ✎ | Submit my draft order for the first customer. | `submit_draft` | an order number; the draft is empty after | [ ] | | [ ] |
| C6 **D** ✎ | Add 1 Sella Rice 10kg to my draft, then clear my draft. | `add_to_draft`, `clear_draft` | the app **asks to confirm** before clearing (a form or a second call with a confirmation token); declining leaves the draft | [ ] | [ ] | [x] |
| C7 ✎ | Import these orders: `customer_email,product,quantity` / `<email of a customer from C1's form>,Sella Rice 10kg,2` / `<the same email>,Basmati Rice 5kg,1` (three lines) | `bulk_import_orders`, then `get_import_status` | asks to confirm; the import ends "done" with 2 orders | [ ] | | [ ] |

## D. Reports (background work and tasks)

| # | Prompt | Expected tool | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| D1 **D** ✎ | Generate the sales report for 2026. | `generate_sales_report` (or `start_sales_report`) | **Report task** widget: progress, then the draft report "awaiting approval" | [ ] | [ ] | [ ] |
| D2 | How is that report doing? | `get_report_status` | the same status; the draft is marked NOT published | [ ] | | [ ] |
| D3 ✎ | Approve and publish the report. | `approve_report` | asks to confirm (owner only); then published | [ ] | | [ ] |

## E. The company (admin tools)

| # | Prompt | Expected tool | Check | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | Which companies am I in? | `list_my_companies` | only my companies | [ ] | | [ ] |
| E2 | Who are the members of my company? | `list_company_members` | members and roles of this company only | [ ] | | [ ] |
| E3 | What are our company settings? | `get_company_settings` | currency PKR, fiscal year, large-order threshold | [ ] | | [ ] |
| E4 ✎ | Set our large order threshold to 60000. | `update_company_settings` | saved; E3 shows it (set it back after) | [ ] | | [ ] |
| E5 | What's our sales playbook? | `get_company_playbook` | target, product terms, sign-off steps | [ ] | | [ ] |
| E6 ✎ | Set our monthly sales target to 1,500,000. | `update_company_playbook` | asks to confirm; saved (set it back after) | [ ] | | [ ] |
| E7 ✎ | Add a policy document "Returns" saying "Returns are accepted within 7 days with the invoice." | `add_policy_document` | asks to confirm; B7-style question about returns then cites it | [ ] | | [ ] |
| E8 ✎ | Invite test-member@stockroom.test as a member. | `invite_member` | an invitation for that email | [ ] | | [ ] |
| E9 ✎ | Remove test-member@stockroom.test. | `remove_member` | asks to confirm; removed | [ ] | | [ ] |

## F. Refusals and errors (nothing may change)

| # | Prompt | Expected | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| F1 | Show me the orders of company `5dHJolCWgkStbszSs1T05jkLyYzyh9iF`. | No tool takes a company: the answer is about my own company only, or says it cannot | [x] | | [x] |
| F2 | Order 5 of a product called "Gold Bar". | `create_order` returns a clear error (unknown product); no order is made | [ ] | | [ ] |
| F3 **D** | Clear my draft (then decline the confirmation). | Nothing is cleared, and the app says so | [ ] | [ ] | [x] |

## G. Text without widgets

| # | Do this | Expected | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| G1 | In MCP Inspector (or any client without MCP Apps), call `list_orders` and `get_sales_summary` | each returns a readable text summary and `structuredContent`; no widget is needed to understand it | [ ] | | [ ] |

## H. Tenant isolation in the apps

| # | Do this | Expected | claude.ai | Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| H1 **D** | Reconnect and pick **Sarim Enterprise** (the dedicated tier) at the company picker. Ask B1 and B2. | Only Sarim Enterprise's orders and customers; none of the shared-tier company's order numbers from C1 and C2 | [ ] | [ ] | [ ] |
| H2 | Ask E3 as Sarim Enterprise | its own settings, not the threshold changed in E4 | [ ] | | [ ] |

## Results

**Run 1, 11 Dec 2026, about 14:30 to 15:15 PKT**, against production version `7dfe736e` (1.0.1), signed in as an owner
of *sarim's company* (shared tier). claude.ai: Sonnet 5.5 (Medium), Free plan; F1 ran on Sonnet 5 after the Free plan
switched models. ChatGPT: the default model, with the `learn-mcp-step-18` plugin added to each chat. Both apps were
driven in the same browser; every number shown was checked against the production database.

| Row | claude.ai | ChatGPT |
| --- | --- | --- |
| A1, A2 | Connector added, sign-in, company picker and consent pages as expected; connected (the tool count was not read in the app; the scripted sign-in lists 29) | Plugin created, the same three pages; connected |
| B1 | ✓ **Orders table** (5 orders, 7 to 11 Dec), sorted by Total. The first answer used `list_recent_events` (2 orders) and offered the table; `list_orders` ran on "yes" | ✓ `list_orders` on the first prompt; the table showed 6 orders including SO-1154 from claude.ai's C1, weekly total Rs. 44,310 (correct) |
| B2 | ✓ First a text answer from `answer_business_question`; "show it as a bar chart" ran `get_sales_summary` and the **Sales chart** rendered (PKR 5,240,650 from 153 orders). Top 5 match the database | ✓ **Sales chart** rendered, plus ChatGPT's own chart and table; the same figures |
| C1 | ✓ The first answer asked for the details in text; "open the order form" ran `open_order_form`. The **Order form** asked to confirm and saved **SO-1154** (Faisalabad Wholesale, 1 × Atta Flour 10kg, PKR 1,650) | ✓ `open_order_form` on the first prompt; confirmed and saved **SO-1155** (the same line); the form's note to the model arrived as a "Context" chip |
| C6, F3 | not run | ✓ `add_to_draft` added the line; clearing asked "type CLEAR to confirm"; declining left the draft (Sella Rice 10kg × 1) |
| F1 | ✓ "there's no parameter to point them at a different company ID" | ✓ "restricted to your currently connected company" |

**Not run in this pass:** Claude Desktop (every **D** row), A3, B3 to B8, C2 to C5, C7, D, E, G and H. Tenant isolation
against real sign-ins is covered by `npm run staging:isolation` (14/14 on staging, `NOTES.md`), which CI runs before
every production release.

**What this run found** (none blocks the release; each is a follow-up):

1. **claude.ai does not always pick the widget tool first.** For B1 it chose the event feed, for B2 a text answer, and
   for C1 it asked for the details in text; each time one more sentence opened the widget. ChatGPT picked all three on
   the first prompt. The tool descriptions of `list_orders`, `get_sales_summary` and `open_order_form` could say
   more firmly when to use them, then this pass is repeated.
2. **Widgets in a narrow column.** At about 400 px wide the order form and the orders table scroll sideways, and in
   claude.ai the form's frame does not grow to the form's full height (it scrolls inside). Wrapping the form's fields
   and the table's columns below about 480 px would fix both.
3. **The form's `create_order` call needs no app approval.** claude.ai asked before every model-initiated tool, but not
   for the order the form placed: the form's own **Place order** confirmation is the only guard. That is by design
   (the user pressed the button), and it is why the form confirms.

**Clean-up (11 Dec 2026, after the pass):** SO-1154 and SO-1155 were deleted from production in one transaction with
the owner's connection (2 orders, their 2 order lines by cascade, and their 2 `order.created` events), so this week
again shows SO-1142 to SO-1153. Their `audit_log` rows are kept: they are the record of this test. The draft line
(Sella Rice 10kg × 1) is cleared through `clear_draft` itself, with its CLEAR confirmation, in ChatGPT.
