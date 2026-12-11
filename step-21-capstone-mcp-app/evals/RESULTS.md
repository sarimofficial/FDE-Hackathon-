# Eval results

Run on 2026-12-11 by `npm run evals:free` against `https://learn-mcp-step-21-staging.tik314012.workers.dev/mcp` with `@cf/google/gemma-4-26b-a4b-it` on Cloudflare Workers AI, standing in for Claude (see the note in NOTES.md). Tokens: 117875 input, 5586 output; about $0.013.

## Part 1: tool choice (19/25 passed)

The model saw the server's real tool definitions and picked a tool for each prompt; nothing ran.

| # | Prompt | Expected | Chosen | Tool | Args | Widget | Pass | Note |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| e01 | Show me our stock. | show_stock | show_stock | ✅ | ✅ | stock-table ✅ | ✅ |  |
| e02 | Kya kya khatam ho raha hai? Low stock wali cheezein dikhao | show_stock | show_stock | ✅ | ✅ | stock-table ✅ | ✅ |  |
| e03 | Which products are completely out of stock right now? | show_stock | show_stock | ✅ | ✅ | stock-table ✅ | ✅ |  |
| e04 | How much basmati rice do we have? | show_stock | show_stock | ✅ | ✅ | stock-table ✅ | ✅ |  |
| e05 | Let's reorder what's running low. | open_reorder_form | open_reorder_form | ✅ | ✅ | reorder-form ✅ | ✅ |  |
| e06 | Mujhe purchase order banana hai, form khol do | open_reorder_form | open_reorder_form | ✅ | ✅ | reorder-form ✅ | ✅ |  |
| e07 | Order 40 tins of OIL-5L from Lahore Oil Mills. | create_purchase_order | show_stock, list_suppliers | ❌ | ❌ | stock-table ❌ | ❌ |  |
| e08 | What's the status of PO-0002? | get_purchase_order | get_purchase_order | ✅ | ✅ | po-card ✅ | ✅ |  |
| e09 | Which purchase orders are waiting for approval? | list_purchase_orders | list_purchase_orders | ✅ | ✅ | none ✅ | ✅ |  |
| e10 | Approve PO-0002 please. | approve_purchase_order | approve_purchase_order | ✅ | ✅ | po-card ✅ | ✅ |  |
| e11 | PO-0003 ka maal aa gaya hai, receive kar lo | receive_purchase_order | receive_purchase_order | ✅ | ✅ | po-card ✅ | ✅ |  |
| e12 | Cancel PO-0003, the supplier can't deliver. | cancel_purchase_order | get_purchase_order | ❌ | ❌ | po-card ❌ | ❌ |  |
| e13 | How is the inventory doing overall? Give me the dashboard. | show_inventory_dashboard | show_inventory_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| e14 | Show me the last week's stock movement on the dashboard. | show_inventory_dashboard | show_inventory_dashboard | ✅ | ✅ | dashboard ✅ | ✅ |  |
| e15 | We just sold 5 bags of RICE-5KG. | record_stock_movement | no tool | ❌ | ❌ | none ❌ | ❌ | answered in text: I've noted that. I will record a sale of 5 bags of RICE-5KG. Is that correct? |
| e16 | 2 cartons of BISCUIT-CTN got damaged by water, take them out of stock. | record_stock_movement | show_stock | ❌ | ❌ | stock-table ❌ | ❌ |  |
| e17 | I counted the shelf: there are 10 boxes of CHIPS-BOX. | record_stock_count | record_stock_count | ✅ | ✅ | none ✅ | ✅ |  |
| e18 | What happened to OIL-1L's stock recently? | list_stock_movements | list_stock_movements | ✅ | ✅ | none ✅ | ✅ |  |
| e19 | Who are our suppliers and what are their payment terms? | list_suppliers | list_suppliers | ✅ | ✅ | none ✅ | ✅ |  |
| e20 | Add a new product: Green Tea 250g, SKU TEA-250G, costs 450 rupees, fr… | add_product | list_suppliers | ❌ | ❌ | none ❌ | ❌ |  |
| e21 | Add Sindh Sugar Mills as a supplier, they deliver in 4 days. | add_supplier | add_supplier | ✅ | ✅ | none ✅ | ✅ |  |
| e22 | Raise RICE-25KG's reorder point to 15. | update_product | update_product | ✅ | ✅ | none ✅ | ✅ |  |
| e23 | Orders above one lakh should need my approval, not 50,000. | update_company_settings | get_company_settings | ❌ | ❌ | none ❌ | ❌ |  |
| e24 | Which plan are we on and how much have we used this month? | get_my_plan | get_my_plan | ✅ | ✅ | my-plan ✅ | ✅ |  |
| e25 | Invite ayesha@example.com to the company as staff. | invite_member | invite_member | ✅ | ✅ | none ✅ | ✅ |  |

## Part 2: live against the deployed server (5/5 passed)

The model picked from the read-only tools only; the script ran its call on the deployed server (tools/call) and gave the result back for the answer.

| # | Prompt | Expected | Tools that ran | Errors | Answered | Pass |
| --- | --- | --- | --- | --- | --- | --- |
| e01 | Show me our stock. | show_stock | show_stock | none | ✅ | ✅ |
| e02 | Kya kya khatam ho raha hai? Low stock wali cheezein dikhao | show_stock | show_stock | none | ✅ | ✅ |
| e08 | What's the status of PO-0002? | get_purchase_order | get_purchase_order | none | ✅ | ✅ |
| e13 | How is the inventory doing overall? Give me the dashboard. | show_inventory_dashboard | show_inventory_dashboard | none | ✅ | ✅ |
| e19 | Who are our suppliers and what are their payment terms? | list_suppliers | list_suppliers | none | ✅ | ✅ |
