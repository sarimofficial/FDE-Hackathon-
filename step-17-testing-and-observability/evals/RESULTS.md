# Eval results

Run on 2026-12-11 by `npm run evals:free` against `https://learn-mcp-step-17.alikhan41744.workers.dev/mcp` with `@cf/google/gemma-4-26b-a4b-it` on Cloudflare Workers AI, standing in for Claude (see the note in NOTES.md). Tokens: 247103 input, 8144 output; about $0.027.

## Part 1: tool choice (26/30 passed)

The model saw the server's real tool definitions and picked a tool for each prompt; nothing ran.

| # | Prompt | Expected | Chosen | Tool | Args | Widget | Pass | Note |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| e01 | Show me this week's orders. | list_orders | list_orders | ✅ | ✅ | orders-table ✅ | ✅ |  |
| e02 | Karachi Foods ke orders dikhao jin mein Basmati Rice tha | list_orders | list_orders | ✅ | ✅ | orders-table ✅ | ✅ |  |
| e03 | How are sales trending month by month? A chart would help. | get_sales_summary | get_sales_summary | ✅ | ✅ | sales-chart ✅ | ✅ |  |
| e04 | What are our top 5 products by revenue? | get_sales_summary | answer_business_question | ❌ | ❌ | none ❌ | ❌ |  |
| e05 | Who are our best customers? | get_sales_summary or answer_business_question | answer_business_question | ✅ | ✅ | none ✅ | ✅ |  |
| e06 | Which city brings in the most revenue for us? | answer_business_question | answer_business_question | ✅ | ✅ | none ✅ | ✅ |  |
| e07 | What was our average order value last month? | answer_business_question | answer_business_question | ✅ | ✅ | none ✅ | ✅ |  |
| e08 | Kaun se products bilkul nahi bike? | answer_business_question | answer_business_question | ✅ | ✅ | none ✅ | ✅ |  |
| e09 | Explain how our sales data is organised. Which tables are there and h… | describe_schema | describe_schema | ✅ | ✅ | none ✅ | ✅ |  |
| e10 | Why did the old spreadsheet show Karachi Foods in two different citie… | compare_designs | compare_designs | ✅ | ✅ | none ✅ | ✅ |  |
| e11 | Can a salesperson give 15% off on a big order, or does a manager have… | search_sales_policy | search_sales_policy | ✅ | ✅ | none ✅ | ✅ |  |
| e12 | Ek customer ko chai banane ke liye kuch chahiye, hum kya recommend ka… | find_products | find_products | ✅ | ✅ | none ✅ | ✅ |  |
| e13 | Record an order for Lahore Traders (orders@lahoretraders.example): 10… | create_order | no tool | ❌ | ❌ | none ❌ | ❌ | answered in text: I'll prepare that order for you. Here are the details: ⏎  ⏎ **Customer:** Lahore Traders (orders@lahoretraders.example) ⏎ **Date:** 2026-12-11 ⏎ **Items:** ⏎ * 10 x Atta  |
| e14 | I want to put in a new order. | open_order_form | open_order_form | ✅ | ✅ | order-form ✅ | ✅ |  |
| e15 | Add 3 Basmati Rice 5kg to my draft order. | add_to_draft | add_to_draft | ✅ | ✅ | none ✅ | ✅ |  |
| e16 | What's our large order threshold set to? | get_company_settings | get_company_settings | ✅ | ✅ | none ✅ | ✅ |  |
| e17 | Draft ready hai, submit kar do. | submit_draft | view_draft | ❌ | ❌ | none ❌ | ❌ |  |
| e18 | Throw away my draft order, I want to start over. | clear_draft | clear_draft | ✅ | ✅ | none ✅ | ✅ |  |
| e19 | Import these orders please: ⏎ customer_email,product,quantity,order_dat… | bulk_import_orders | bulk_import_orders | ✅ | ✅ | none ✅ | ✅ |  |
| e20 | Did my order import finish? Any rows fail? | get_import_status | get_import_status | ✅ | ✅ | none ✅ | ✅ |  |
| e21 | Start the year-end sales report for 2025. | start_sales_report or generate_sales_report | start_sales_report | ✅ | ✅ | none ✅ | ✅ |  |
| e22 | Is the sales report done yet? | get_report_status | get_report_status | ✅ | ✅ | report-task ✅ | ✅ |  |
| e23 | I've reviewed the draft of report 3f6c2a1e-8d4b-4c7a-9e2f-5b1d0a7c9e4… | approve_report | approve_report | ✅ | ✅ | none ✅ | ✅ |  |
| e24 | What's happened recently? Any new orders since this morning? | list_recent_events | list_recent_events | ✅ | ✅ | none ✅ | ✅ |  |
| e25 | Who is in our company and what are their roles? | list_company_members | list_company_members | ✅ | ✅ | none ✅ | ✅ |  |
| e26 | Bilal left the company. Remove bilal.ahmed@example.com from our accou… | remove_member | remove_member | ✅ | ✅ | none ✅ | ✅ |  |
| e27 | What is our monthly sales target? | get_company_playbook | get_company_playbook | ✅ | ✅ | none ✅ | ✅ |  |
| e28 | We now invoice in dollars. Change our currency to USD. | update_company_settings | get_company_settings | ❌ | ❌ | none ❌ | ❌ |  |
| e29 | Invite ayesha.khan@example.com to the company as an admin. | invite_member | invite_member | ✅ | ✅ | none ✅ | ✅ |  |
| e30 | What's the weather like in Lahore today? | no tool | no tool | ✅ | ✅ | none ✅ | ✅ | answered in text: I'm sorry, but I don't have access to real-time weather information. I can only help you with questions regarding your company's sales, products, orders, and po |

## Part 2: live against the deployed server (4/5 passed)

The model picked from the read-only tools only; the script ran its call on the deployed server (tools/call) and gave the result back for the answer.

| # | Prompt | Expected | Tools that ran | Errors | Answered | Pass |
| --- | --- | --- | --- | --- | --- | --- |
| e01 | Show me this week's orders. | list_orders | list_orders | none | ✅ | ✅ |
| e04 | What are our top 5 products by revenue? | get_sales_summary | answer_business_question | none | ✅ | ❌ |
| e06 | Which city brings in the most revenue for us? | answer_business_question | answer_business_question | none | ✅ | ✅ |
| e11 | Can a salesperson give 15% off on a big order, or does a manager have… | search_sales_policy | search_sales_policy | none | ✅ | ✅ |
| e24 | What's happened recently? Any new orders since this morning? | list_recent_events | list_recent_events | none | ✅ | ✅ |
