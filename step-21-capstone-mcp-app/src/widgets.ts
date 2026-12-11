// The widgets: screens the chat app renders inside the chat, in a sandboxed iframe, when a tool linked to one of them
// is called (MCP Apps, book lessons 20.3 and 20.6).
//
// Each widget is a UI resource: one self-contained HTML file built by
// `npm run build:widgets` (React, CSS and JavaScript inlined) and imported here as
// text, so it ships inside the Worker. The HTML is the same static file for every
// company and holds no data: the data arrives later, as the linked tool's result,
// for the company in the caller's token.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import stockTableHtml from "../dist/widgets/stock-table.html";
import reorderFormHtml from "../dist/widgets/reorder-form.html";
import poCardHtml from "../dist/widgets/po-card.html";
import dashboardHtml from "../dist/widgets/dashboard.html";
import myPlanHtml from "../dist/widgets/my-plan.html";

export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom/stock-table.html",
    name: "Stock table",
    description: "Shown by show_stock: a sortable table of products with stock on hand, reorder point, value and an ok, low or out badge.",
    html: stockTableHtml,
  },
  reorderForm: {
    uri: "ui://stockroom/reorder-form.html",
    name: "Reorder form",
    description:
      "Shown by open_reorder_form: the products to reorder with suggested quantities, grouped by supplier; the user adjusts them and " +
      "places one purchase order per supplier.",
    html: reorderFormHtml,
  },
  poCard: {
    uri: "ui://stockroom/po-card.html",
    name: "Purchase-order card",
    description: "Shown by create_purchase_order and get_purchase_order: one purchase order with its status, lines, total and next step.",
    html: poCardHtml,
  },
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Inventory dashboard",
    description: "Shown by show_inventory_dashboard: headline numbers, units sold and received per day, top sellers and what to reorder.",
    html: dashboardHtml,
  },
  // Step 20: the company's plan and usage. Its upgrade buttons only open a link outside the chat; no checkout inside.
  myPlan: {
    uri: "ui://stockroom/my-plan.html",
    name: "My plan",
    description: "Shown by get_my_plan: the company's plan, this month's usage against its limit, and upgrade buttons that open Stripe outside the chat.",
    html: myPlanHtml,
  },
} as const;

export function registerWidgets(server: McpServer) {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
            // No csp: the widgets load nothing from any other address, so the host's
            // default (block everything outside) is exactly right. prefersBorder asks
            // for the host's usual card, because hosts' defaults differ.
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );
  }
}
