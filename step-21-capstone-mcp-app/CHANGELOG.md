# Changelog

Every production release of Stockroom Inventory (`learn-mcp-step-21`). Versions follow semantic versioning:
a **major** version breaks something a client relies on (a tool removed or renamed, an argument made required), a
**minor** version adds something (a tool, a widget, an optional argument), and a **patch** fixes something without
changing what clients see. The version is in `package.json` and the server's name and version in `src/server.ts`, and
each Worker version uploaded for a release carries the same tag (`--tag v1.0.0`). How to release: `RELEASE.md`.

## 1.0.0, not released yet (step 21, the capstone)

The first release of Stockroom Inventory, built from the step 20 sales server. It goes to staging and production on
a new Cloudflare account and a new Neon project at the first deploy (`ENVIRONMENTS.md`).

- **24 tools** for a small distributor's stockroom: stock (`show_stock`, `list_stock_movements`,
  `record_stock_movement`, `record_stock_count`), the catalog and suppliers (`add_product`, `update_product`,
  `list_suppliers`, `add_supplier`), purchase orders (`open_reorder_form`, `create_purchase_order`,
  `get_purchase_order`, `list_purchase_orders`, `approve_purchase_order`, `receive_purchase_order`,
  `cancel_purchase_order`), the dashboard (`show_inventory_dashboard`), the company (`list_company_members`,
  `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`) and the
  plan (`get_my_plan`, `upgrade_plan`).
- **5 screens**: the stock table, the reorder form, the purchase-order card, the KPI dashboard and My plan.
- **Data** in Neon, normalized to 3NF (migrations `0001_app_roles` to `0005_billing`): suppliers, products, stock
  movements (stock on hand is their sum), purchase orders and their lines, company settings (currency and the
  purchase-order approval threshold), the audit log and billing. Forced row-level security on every table, and a
  Worker role with no `DELETE` or `TRUNCATE`.
- **Security** from step 16: scopes `inventory:read`, `inventory:write` and `inventory:admin`; typed confirmations
  for approving (APPROVE) and cancelling (CANCEL) a purchase order and removing a member (REMOVE); outsider text
  marked as data; per-person rate limits; an audit row per tool call (`SECURITY.md`).
- **Extras chosen:** self-serve billing (Free, Pro $19, Team $49; units checked on every call; Stripe test-mode
  checkout and webhook, `BILLING.md`) and a directory submission pack (`DISTRIBUTION.md`, `UPGRADE_LINKS=off` for a
  ChatGPT listing).
- **Environments:** development (local only), staging (two test companies, `npm run staging:isolation` and
  `npm run evals:staging` as the gate) and production. CI runs the architecture check and the tests; deploys are by
  hand.
- **Left out from the sales server:** the sales tools and questions, orders and draft orders, search by meaning
  (pgvector, embeddings and the Workers AI binding), policies, playbooks and skills over MCP, CSV imports (Queues),
  reports (Workflows), MCP Tasks, Events and webhooks, the enterprise tier's dedicated database (the router and
  scripts still handle one, but no company uses it), and the cost confirmation for big reports.

## Before 1.0.0

Built from the step 20 sales server (`learn-mcp-step-20`).
