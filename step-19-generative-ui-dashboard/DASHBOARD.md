# The intent-driven sales dashboard (step 19)

Stockroom's users ask questions, not for screens. "How did we do last quarter?" needs headline numbers against the
quarter before; "show me last quarter's sales forecast" needs a trend with an estimate. Step 19 lets the model build
the screen for the question, from **approved parts** only (book lesson 20.10):

- **The model chooses** the panels, their order, the period and a heading: the `show_dashboard` tool's input.
- **The server fills** each panel with the caller's company's live data: fixed SQL with the company as `$1`, inside
  the caller's `forTenant` transaction (row-level security), plus the person's own draft (Durable Object), import
  (Queue) and report (Workflow). See `src/dashboard.ts`.
- **The widget draws** only the kinds it knows, each with one reviewed component from the widget library. It never
  receives HTML, SQL or code from the model. An unknown kind is skipped with a note. See `widgets/dashboard/`.

So the model can compose any screen the parts allow, and nothing else: it cannot add a query, a company or markup.

## The ten example intents

| # | What the user says | Tool | Panels the model should pick | Widget | Where the data comes from |
| --- | --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` (Q3: 2026-07-01 to 2026-09-30) | `kpis`, `trend`, `ranking` by product | Dashboard | Neon: KPI SQL, `monthly_revenue`, `top_products` |
| 2 | "Show me last quarter's sales forecast." | `show_dashboard` (Q3) | `trend` with `forecast_months: 3`, `kpis` | Dashboard | Neon: `monthly_revenue` + a straight line through full months |
| 3 | "Give me a dashboard for November." | `show_dashboard` (Nov) | `kpis`, `trend`, `ranking` by product, `ranking` by customer | Dashboard | Neon |
| 4 | "What needs my attention today?" | `show_dashboard` (last 90 days) | `draft`, `imports`, `reports`, `quiet_customers` | Dashboard | Durable Object, Queue records, Workflow records, Neon |
| 5 | "Which customers have gone quiet?" | `show_dashboard` | `quiet_customers`, `ranking` by customer | Dashboard | Neon: `customers_by_last_order`, `best_customers` |
| 6 | "Compare our cities and categories." | `show_dashboard` | `ranking` by city, `ranking` by category | Dashboard | Neon: `revenue_by_city`, `revenue_by_category` |
| 7 | "Monthly sales review for November." | the `monthly-sales-review` skill, which calls `show_dashboard` once, then writes the review | `kpis`, `trend`, two rankings, `quiet_customers` | Dashboard | Neon, then the company playbook |
| 8 | "Show me a chart of revenue by month." | `get_sales_summary` (`group_by: month`): one view, no dashboard needed | none | SalesChart | Neon |
| 9 | "List Karachi Foods' orders from October." | `list_orders`: a list to sort and page, not an overview | none | OrdersTable | Neon |
| 10 | "I want to enter a new order." | `open_order_form`: input, not a view | none | OrderForm | Neon (pickers), then `create_order` |

Intents 8 to 10 are deliberate: a fixed screen is still the right answer when the user wants one view, a list to
page through, or a form. `show_dashboard`'s description says so, and `get_sales_summary`'s description points
overview questions the other way.

## The panels (the approved parts)

| Kind | Shows | Options | Component |
| --- | --- | --- | --- |
| `kpis` | revenue, orders, average order, customers, each with the change against the period just before (same length) | none | `KpiCard` ×4 |
| `trend` | revenue by month; part months marked | `forecast_months` 0 to 3 | `ColumnChart` (estimates dashed) + `NumbersTable` |
| `ranking` | top items by revenue | `by`: product, customer, category, city; `limit` up to 10 | `BarList` |
| `orders` | the latest orders in the period | `limit` up to 20 | `DataTable` |
| `quiet_customers` | customers longest without an order (all time) | `limit` up to 20 | `DataTable` |
| `draft` | the person's own draft order | none | `DataTable` |
| `imports` | the person's latest bulk import | none | status line |
| `reports` | the person's latest sales report | none | status line |

At most 6 panels. One period (`from`, `to`, inclusive) for all of them; without dates, the last 90 days.

## The forecast, and why it is this plain

The estimate is a least-squares straight line through the **full** months of the period, carried on for 1 to 3
months. A part month (the period starts or ends mid-month) is left out of the line, because it would drag the line
down. It needs at least 3 full months, and it never goes below zero. Both the widget (dashed bars, a note) and the
text say it is an estimate from the trend that knows nothing of seasons, prices or new customers. A model
inventing numbers, or a black-box forecast nobody can explain to the client, would be worse than this.

## The widget library

`widgets/shared/components.tsx`: `KpiCard`, `ColumnChart`, `BarList`, `DataTable`, `NumbersTable`, with the same prop
style (a `label` for screen readers, the data, the currency) and one theme (`widget.css`'s variables, from the
host). The SalesChart widget was moved onto the same parts, so a fix lands in both. The order form and the report
task stay whole widgets: they call the server themselves, so they are the library's form and report.

## Tenant isolation

- `show_dashboard` takes no company or user (architecture rule 4), and its input schema is strict at the top and in
  each panel, so `org_id` anywhere in the input is refused (test/dashboard.test.ts).
- Every Neon query is fixed SQL with `org_id = $1` (the KPI SQL is in the data matrix's query check), run as the
  Worker role under forced row-level security in the caller's transaction.
- The draft, import and report panels read only the caller's own (the Durable Object is named from the verified
  company and person; imports and reports are filtered by both).
- The cross-tenant suite calls `show_dashboard` with every panel, as an admin of each company in turn, over a period
  covering all orders, and checks no marker of the other company appears.
- Company names in the text are JSON-quoted and the tool carries the untrusted-data notice (`src/untrusted.ts`).
