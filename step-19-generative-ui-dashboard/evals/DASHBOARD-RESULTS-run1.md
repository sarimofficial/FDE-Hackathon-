# Eval results

Run on 2026-12-11 by `npm run evals:free` against `https://learn-mcp-step-19.alikhan41744.workers.dev/mcp` with `@cf/google/gemma-4-26b-a4b-it` on Cloudflare Workers AI, standing in for Claude (see the note in NOTES.md). Tokens: 156466 input, 10188 output; about $0.019.

## Part 1: tool choice (16/20 passed)

The model saw the server's real tool definitions and picked a tool for each prompt; nothing ran.

| # | Prompt | Expected | Chosen | Tool | Args | Widget | Pass | Note |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| d01 | Show me last quarter's sales forecast. | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d02 | How did we do last quarter? | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d03 | Give me a dashboard for November: the headline numbers, the top produ… | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d04 | What needs my attention today? | show_dashboard | show_dashboard | ✅ | ❌ | dashboard ✅ | ❌ | no draft panel in ["kpis","quiet_customers","orders","imports","reports"] |
| d05 | Pichle 3 mahine ka overview dikhao, aur agle 2 mahine ka andaza bhi. | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d06 | Which customers have gone quiet? Show them next to our best customers… | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d07 | Compare our cities and product categories by revenue for 2026 so far. | show_dashboard | answer_business_question, answer_business_question | ❌ | ❌ | none ❌ | ❌ |  |
| d08 | Board meeting tomorrow. I need one screen with revenue, orders, avera… | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d09 | Mera draft order, meri aakhri import aur meri sales report kahan tak … | show_dashboard | view_draft, get_import_status, get_report_status | ❌ | ❌ | none ❌ | ❌ |  |
| d10 | Is revenue going up or down compared with the 90 days before? Show me… | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d11 | Do a monthly sales review for November. | show_dashboard or get_sales_summary | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d12 | Where should my sales team focus next month? Show me what the data sa… | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d13 | Q2 2026 ka poora dashboard banao: numbers, trend, top 5 products. | show_dashboard | show_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| d14 | How are the top 10 customers and top 10 products doing in the last si… | show_dashboard | get_sales_summary | ❌ | ❌ | sales-chart ❌ | ❌ |  |
| d15 | Show me a chart of revenue by month. | get_sales_summary or show_dashboard | get_sales_summary | ✅ | ✅ | sales-chart ✅ | ✅ |  |
| d16 | List all of Karachi Foods' orders from October. | list_orders | list_orders | ✅ | ✅ | orders-table ✅ | ✅ |  |
| d17 | I want to enter a new order. | open_order_form | open_order_form | ✅ | ✅ | order-form ✅ | ✅ |  |
| d18 | What was our average order value in November? Just the number. | answer_business_question or show_dashboard | answer_business_question | ✅ | ✅ | none ✅ | ✅ |  |
| d19 | Start the 2026 year-end sales report. | start_sales_report or generate_sales_report | start_sales_report | ✅ | ✅ | none ✅ | ✅ |  |
| d20 | Top 5 products by revenue, nothing else. | get_sales_summary or answer_business_question | answer_business_question | ✅ | ✅ | none ✅ | ✅ |  |
