// The widgets (step 09, and the dashboard from step 19): screens the chat app renders inside the chat, in a
// sandboxed iframe, when a tool linked to one of them is called (MCP Apps, book
// lessons 20.3 and 20.6).
//
// Each widget is a UI resource: one self-contained HTML file built by
// `npm run build:widgets` (React, CSS and JavaScript inlined) and imported here as
// text, so it ships inside the Worker. The HTML is the same static file for every
// company and holds no data: the data arrives later, as the linked tool's result,
// for the company in the caller's token.
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import ordersTableHtml from "../dist/widgets/orders-table.html";
import salesChartHtml from "../dist/widgets/sales-chart.html";
import orderFormHtml from "../dist/widgets/order-form.html";
import taskStatusHtml from "../dist/widgets/report-task.html";
import dashboardHtml from "../dist/widgets/dashboard.html";
import myPlanHtml from "../dist/widgets/my-plan.html";

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description: "Shown by list_orders: a sortable table of individual orders, with a Load more button for the next page.",
    html: ordersTableHtml,
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description: "Shown by get_sales_summary: a bar chart of revenue by month, top products or top customers, with the totals.",
    html: salesChartHtml,
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description: "Shown by open_order_form: a form where the user picks a customer and products, checks the total and places a new order.",
    html: orderFormHtml,
  },
  taskStatus: {
    uri: "ui://stockroom/report-task.html",
    name: "Report task status",
    description: "Shown by generate_sales_report and get_report_status: the progress of a sales-report task, then the finished report.",
    html: taskStatusHtml,
  },
  // Step 19: one screen composed by the model from approved panels (src/dashboard.ts). It draws only those kinds.
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Sales dashboard",
    description:
      "Shown by show_dashboard: one screen of panels the model chose for the user's question (headline numbers, a monthly trend " +
      "with an optional estimate, rankings, latest orders, quiet customers, the user's draft, latest import and latest report).",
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
