# Tool review: overlapping or confusing tools

From the eval run of 2026-12-11 (`RESULTS.md`) and a read of all 29 tool definitions. These are **proposals for the product owner to decide**; nothing here has been changed in the code. Each proposal changes what the model sees, so after a decision: change the tool, rerun `npm run evals` (or `npm run evals:free`), and keep the change only if the score holds or improves.

## 1. `get_sales_summary` and `answer_business_question` overlap (the eval caught this)

`answer_business_question` has three reports that do the same job as `get_sales_summary`:

| `answer_business_question` report | Same as `get_sales_summary` |
| --- | --- |
| `monthly_revenue` | `group_by: "month"` |
| `top_products` | `group_by: "product"` |
| `best_customers` | `group_by: "customer"` |

**Evidence:** e04 "What are our top 5 products by revenue?" went to `answer_business_question` (`top_products`) instead of `get_sales_summary`, in part 1 and again live in part 2. The answer was right, but the user got a text list instead of the sales chart. e05 "Who are our best customers?" also went to `answer_business_question` (accepted either way).

**Proposal (recommended):** remove `monthly_revenue`, `top_products` and `best_customers` from `answer_business_question`, so totals by month, product or customer always go to `get_sales_summary` and its chart. `answer_business_question` keeps the questions only it can answer: revenue by category or city, average order value, repeat customers, products not sold, sale prices by product, customers by last order.
**Alternative:** keep both, and add to `answer_business_question`'s description: "For totals by month, product or customer, use get_sales_summary instead: it shows a chart."
**Decision:** ______

## 2. `start_sales_report` and `generate_sales_report` do the same job

Both start the year-end sales report as a background job that waits for an admin's approval. `start_sales_report` is step 13's Workflow tool; `generate_sales_report` is step 14's MCP Task version of the same Workflow, which also takes up to three years and shows the report-status widget.

**Evidence:** e21 "Start the year-end sales report for 2025" went to `start_sales_report`. The eval accepts both, because today both are correct, but a model has to choose between two tools with nearly the same description.

**Proposal (recommended):** retire `start_sales_report` and keep `generate_sales_report` (it works in clients without Tasks too, and has the widget). `get_report_status` and `approve_report` stay.
**Alternative:** keep `start_sales_report` but rename it to `start_sales_report_job` and say in its description "Prefer generate_sales_report; this tool exists for older clients."
**Decision:** ______

## 3. The model reads before it writes (not an overlap: a choice about the eval)

Three write prompts did not get the write tool first:

- e13 "Record an order for Lahore Traders…": the model wrote the order out and waited for a confirmation instead of calling `create_order`.
- e17 "Draft ready hai, submit kar do": `view_draft` first, before `submit_draft`.
- e28 "Change our currency to USD": `get_company_settings` first, before `update_company_settings`.

These are careful, reasonable first moves, and a person would see the write happen one turn later. The eval only grades the first tool call of a single turn, so it counts them as failures.

**Proposal (recommended):** no tool change. Make the eval two-turn for write prompts (accept "a read, then the expected write"), and record these three as "read first" rather than wrong.
**Alternative:** tell the model in `create_order`'s and `submit_draft`'s descriptions that it may call them directly once the user has given every detail, since `create_order` is all-or-nothing and `submit_draft` returns what it saved.
**Decision:** ______

## 4. `get_company_playbook` answers policy questions it cannot answer (the ChatGPT pass caught this)

**What happened.** Two discount questions in ChatGPT went to the wrong tool (`evals/MANUAL-PASS.md`):

- "How much discount can a salesperson give without approval?" went to `get_company_playbook`.
- e11 reused that playbook answer.

The playbook has no discount rule, so ChatGPT told the user the rule "is not defined". In fact the company's policy documents say:

- 10% to 15% needs the sales manager's written approval;
- nothing above 15%, ever.

`search_sales_policy` would have found and cited them. The playbook's "sign-off steps" sound like approvals, and its description never says where discount rules live.

**Proposal (recommended):** two text changes.

- Add one sentence to `get_company_playbook`'s description: "Discount limits, returns, credit terms and other policy rules are not in the playbook: use search_sales_policy for those."
- Have the tool's text answer say the same when the user's question is about a policy.

Then rerun e11 in ChatGPT.

**Decision:** ______

## 5. "What's new since this morning" goes to `list_orders`, not `list_recent_events`

**What happened.** For e24, ChatGPT called `list_orders`. The orders it showed were right, but it could not say when today each one arrived. `list_recent_events` carries that time.

**Proposal:** one sentence in `list_orders`' description: "For what is new or what happened since a time, use list_recent_events."

**Decision:** ______

## Checked and fine

- `get_company_settings` (currency, fiscal year, large-order threshold) and `get_company_playbook` (sales target, product terms, sign-off steps) sound alike but were never confused (e16, e27 pass).
- Order entry has five ways in: `create_order`, the draft tools (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`) and `open_order_form`. Each prompt went to the right one (e14, e15, e18), so no merge is proposed.
- No tool takes a company or user ID, and the eval prompts that name other people (e26, e29) map to their email argument only.

## Not covered by the 30 prompts

`list_my_companies`, `update_company_playbook`, `add_policy_document` and `generate_sales_report` (only as the accepted alternative in e21). Add prompts for them in the next round.
