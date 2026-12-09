# Step 09: Generative UI with MCP Apps, my notes

**Live MCP URL:** https://learn-mcp-step-09.mrsarimofficial.workers.dev/mcp

The step 08 server, copied as `learn-mcp-step-09`, now shows three React widgets inside the chat: an orders table, a sales chart and an order form. The model chooses which one fits the question. Every tool still returns text too, so a client without widgets still works. The widgets use only the standard MCP Apps API (`@modelcontextprotocol/ext-apps` 2.0.4), so the same HTML runs in Claude and ChatGPT.

## What was built (prompts 1 to 7)

| Piece | Where |
| --- | --- |
| Three widgets in React: `OrdersTable` (sortable, Load more), `SalesChart` (SVG bars, no chart library, a "Show the numbers" table), `OrderForm` (customer and product pickers, running total, confirm step, placed result) | `widgets/` |
| One shared hook (`useWidget`: `useApp` + `useHostStyles`), PKR formatting, loading, error and empty states | `widgets/shared/` |
| Each widget is built into one self-contained HTML file with Vite and `vite-plugin-singlefile`: 450.0, 451.5 and 453.4 KB (128 to 129 KB gzipped). The build fails over 512 KB or if a file points at an outside address | `vite.widgets.config.ts`, `scripts/build-widgets.mjs` |
| The HTML ships inside the Worker (a Wrangler `rules` entry loads `*.html` as text), so there is no file read at run time. `dist/` is git-ignored and `build:widgets` runs before `dev`, `test` and `deploy` | `wrangler.jsonc`, `src/widgets.d.ts` |
| Three `ui://stockroom/...` resources with `RESOURCE_MIME_TYPE`, `prefersBorder`, and no `csp` (the default blocks every outside address, and the widgets load nothing from outside) | `src/widgets.ts` |
| Tools (16 in all): `list_orders` and `get_sales_summary` are now `registerAppTool` with `_meta.ui.resourceUri`; new read-only `open_order_form` returns the company's customers and products (200 each at most) for the pickers; `create_order` is unchanged and still visible to the model | `src/server.ts` |
| The form's two queries, `WHERE org_id = $1 ... LIMIT`, run through the same tenant helper and are in the data matrix's fixed-query check | `src/orders.ts`, `test/data-matrix.test.ts` |
| Tool descriptions say when each tool is the right one (table for a list, chart for totals and trends, form when the user wants to enter an order but has not given every detail) | `src/server.ts` |

**How a widget calls the server.** The form calls `create_order` with `app.callServerTool`. The call goes through the host to `/mcp` with the same signed-in token, so the company comes from the token every time, `forTenant` and row-level security apply, and a widget can never pick a company. Then the form tells the model with `app.updateModelContext` (no extra chat message).

## Tests

`npm test` on `step-09-dev`: **177 of 177 pass** (12 files, 9 Dec 2026), typecheck clean for the Worker and the widgets. New in step 09:
- `test/widgets.test.ts`: `resources/list` and `resources/read`, the mime type, self-contained HTML with no company data, the `_meta.ui` link on the three tools, `list_orders` next page with the same filters and a cursor from another company refused, the sorting, chart and form helpers, `open_order_form` per company, a forged `org_id` refused, and guards on the tool descriptions.
- `test/server.test.ts` (sixteen tools with their annotations), `test/data-matrix.test.ts` (the form queries) and `test/tenancy/cross-tenant.test.ts` (`open_order_form` in the tool sweep, and the resources test).

## Live deploy and companies (9 Dec)

- Own resources for step 09: a KV namespace, Hyperdrive `learn-mcp-step-09-sales` (`a4f42382…`) and `learn-mcp-step-09-enterprise` (`c6ec0573…`) with query caching off, D1 `learn-mcp-step-09-auth`, Neon branch `step-09` (`neondb` and `stockroom_enterprise`). A new `BETTER_AUTH_SECRET`, generated and piped straight to Wrangler.

| Company | Tier, database | Client | Orders | Policies |
| --- | --- | --- | --- | --- |
| sarim's company | shared, `neondb` | Claude | 142 (141 seeded, SO-1142 placed from the form) | standard set |
| Sarim Enterprise | dedicated, `stockroom_enterprise` | ChatGPT | 142 (141 seeded, SO-1142 placed from the form) | enterprise set |

Each company numbers its orders on its own, so both now have an SO-1142, and neither can see the other's.

- **Membership:** sarim is admin of both and picks one on the "Choose a company" page. This time Claude is on sarim's company and ChatGPT on Sarim Enterprise (the other way round from step 08), so the two clients show different data on purpose. D1 confirms it: each client's consent is tied to one company.
- **Claude connector:** Claude's free plan allows one custom connector, so the step 08 connector was removed. The step 08 server is still live. In ChatGPT the server was added with **Add custom MCP server** in Plugins (OAuth was found by itself).

## Live test in Claude and ChatGPT (9 Dec)

| Prompt | Claude (sarim's company) | ChatGPT (Sarim Enterprise) |
| --- | --- | --- |
| "Show me my latest 15 orders" | `list_orders`, orders table widget; **Load more** went from 15 to 30 rows | "Opened Show orders in a table", widget; **Load more** 15 to 30 |
| "How have our sales gone month by month?" | `get_sales_summary`, monthly bar chart, PKR 5,088,230 from 141 orders | Chart widget with the same figures; ChatGPT then drew its own second chart and table under it |
| "Which products sell best, and who are my top customers?" | Two charts (by product, by customer): Claude called `get_sales_summary` twice | not run |
| "I want to enter a new order" | `open_order_form`, the form; picked Faisalabad Wholesale and 1 × Atta Flour 10kg, **Review order**, then **Place order**: "SO-1142 saved", PKR 1,650. "Show me my latest 5 orders" then listed SO-1142 first | "Opened Open the order form": the form with 8 customers and 10 products. Picked Faisalabad Wholesale and 1 × Atta Flour 10kg, **Review order**, **Place order**: "SO-1142 saved", PKR 1,650. "Show me my latest 3 orders" then listed SO-1142 first, and ChatGPT added "Your new order has been successfully recorded" |
| "What does our sales policy say about returns?" (no widget wanted) | Text only: line 4 needs the original invoice number, line 5 refunds as credit within 7 working days | Text only: 30-day return window, a return authorisation number is mandatory |
| "Who are the members of my company?" (no widget wanted) | Text only: one member, an admin | not run |
| "Show me all orders placed on or after 1 December 2026" | not run | The table widget's empty state: "No orders match." |

Screenshots: [claude.png](claude.png) (the orders table in Claude) and [chatgpt.png](chatgpt.png) (the same widget in ChatGPT). ChatGPT's sidebar was hidden to keep personal chat titles out.

## Portability checklist

| Check | Claude | ChatGPT | Same? |
| --- | --- | --- | --- |
| The widget renders | Yes, in a card headed `learn-mcp-step-09 · list_orders` (the tool's name) | Yes, under "Opened Show orders in a table" (the tool's title) | Both work; the header differs |
| The model picks the right widget | Table for orders, chart for the monthly question, two charts for products and customers, the form for "enter a new order" | Table, chart and form for the same three prompts | Yes |
| Theme | Dark and light both followed the host (I switched the browser tab's colour scheme; no account setting changed) | Same | Bar colour is the host's `--color-ring-primary`: grey in Claude, blue in ChatGPT |
| Tool callback (Load more) | 15 to 30 rows | 15 to 30 rows | Yes |
| The form places an order | Placed SO-1142, and it showed in the table | Placed SO-1142 (in its own company), and it showed in the table | Yes |
| Error state | No live server error triggered. The form checks the same rules as `create_order` before sending (customer, date not after today, quantity 1 to 1000, no repeated product), so one is hard to cause; the server's errors are covered by tests | The empty state ("No orders match.") showed, and the form's own messages ("Add at least one product.", "Pick a product on every line, or remove the empty line.") showed while the form was incomplete | Server errors only in tests |
| Text fallback | The policy and members answers are plain text. No client without widgets was tried live; the tests check that each tool still returns text | Same | Not tried without widgets |
| Company isolation | Sees SO-1142, the standard returns rule (14 days, invoice number) | Sees no order after 1 December and the enterprise returns rule (30 days, return authorisation number) | Each client sees only its own company |
| Narrow pane (about 400 to 570 px wide, the app's browser pane) | The table's Total column is off to the right and needs a horizontal scroll; the chart has its own small scrollbar | Same | Yes |
| Other differences | Asked before `list_orders` and `open_order_form` (Allow once, Always allow). No prompt appeared when the form called `create_order`. Reopened chats redraw the widgets after about 15 seconds, and the reopened form was blank again instead of "Order placed" | No approval prompt appeared in these runs. After a reload the widgets redrew in about 8 seconds. Adds its own chart and table beside ours. After the form placed the order, a "Context" pill appeared in the message box (the `updateModelContext` note) and the next answer used it | See the left two columns |

## Things I found on the way

- Claude noticed that SO-1141 was missing from "latest 5". It is not a gap: SO-1141 is a seed order dated 2026-03-14, so it is not among the newest by date. The company now has SO-1001 to SO-1142, 142 orders.
- Each widget came to about 450 KB because React and the ext-apps code are bundled in. I raised the budget in the build script from 300 to 512 KB and wrote the reason there. Gzipped they are 128 KB.
- Cross-tenant suite: `resources/list` now returns the same three widget URIs to every company (the HTML holds no data), and the "Resource not found" error repeats the caller's own URI, so the test removes that URI before looking for another company's id.
- The first `BETTER_AUTH_SECRET` I generated was 48 zero bytes (Windows PowerShell 5.1 has no `RandomNumberGenerator.Fill`). I caught it before the deploy and made a new one with `GetBytes`.
- The Hyperdrive script took the dummy IDs I had typed into `wrangler.jsonc` for real ones, so I restored the placeholders, ran it again, and then wrote the real IDs.

**Commit:** for this commit I asked Claude to run the commit and tag commands with my git identity. I review the commit before it is pushed.

## Reflection

1. Kya seekha: Is step mein maine MCP tools ke zariye orders dekhna, sales reports check karna, monthly sales analyze karna aur naye orders enter karna seekha.
2. Kya mushkil tha aur kaise hal kiya: Shuru mein different tools aur unke parameters samajhna mushkil tha, lekin practical testing aur sahi queries use karke problems solve ki.
3. Aage kya seekhunga: Main future mein MCP integrations, automation, database management aur AI agents ko aur deeply seekhunga taake business workflows ko efficiently automate kar sakun.
