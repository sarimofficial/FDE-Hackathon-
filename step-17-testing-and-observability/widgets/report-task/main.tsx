// TaskStatus widget (step 14): follows one sales-report task, showing its progress and then
// the finished report. It is linked to generate_sales_report (the tool that starts the task)
// and get_report_status (which checks on it).
//
// It never decides anything for the person: it only reads the report with get_report_status
// (the same call the model would make, so the same sign-in, company and row-level security)
// every few seconds until the report settles. Confirming a large report and cancelling are
// done through the task itself (tasks/update, tasks/cancel) by the chat app, not from here.
import { useEffect, useState } from "react";
import { Frame, mount, pkr, textOf, useWidget, type ToolResult } from "../shared/widget";
import { headline, isSettled, needsAnswer, percentDone, type ReportView } from "./progress";
import "./report-task.css";

const POLL_MS = 3000;

function TaskStatus() {
  const state = useWidget<ReportView>("TaskStatus");
  const [live, setLive] = useState<ReportView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const first = state.data;
  const view = live ?? first;
  const reportId = first?.report_id ?? null;
  const app = state.app;

  useEffect(() => {
    if (!app || !reportId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const result = (await app!.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } })) as ToolResult;
        if (stopped) return;
        if (result.isError || !result.structuredContent) {
          setProblem(textOf(result) || "The report's status could not be read.");
          return;
        }
        setProblem(null);
        const next = result.structuredContent as unknown as ReportView;
        setLive(next);
        if (isSettled(next.status) || needsAnswer(next.status)) return;
      } catch (error) {
        if (stopped) return;
        setProblem((error as Error).message);
      }
      timer = setTimeout(check, POLL_MS);
    }
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, reportId]);

  const percent = view ? percentDone(view) : null;
  const report = view?.report ?? null;
  const topMonth = report ? Math.max(1, ...report.by_month.map((month) => month.revenue)) : 1;

  return (
    <Frame title="Sales report task" state={state}>
      {view && (
        <>
          <p className="headline">
            {headline(view)}
            <span className="state">{view.status.replace("_", " ")}</span>
          </p>
          {!isSettled(view.status) && (
            <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} aria-label="Report progress">
              <span style={{ width: `${percent ?? 5}%` }} />
            </div>
          )}
          {view.status === "running" && (
            <p className="note" aria-live="polite">
              {view.orders_read ?? 0}
              {view.orders_total ? ` of ${view.orders_total}` : ""} orders read{view.pages_read ? ` (page ${view.pages_read})` : ""}.
            </p>
          )}
          {needsAnswer(view.status) && (
            <p className="note">
              This report covers more than a year of orders{view.orders_total ? ` (${view.orders_total} orders)` : ""}. Nothing has been read yet. Answer the
              confirmation in the chat to go on, or cancel the task.
            </p>
          )}
          {view.stopped_reason && <p className="note error">{view.stopped_reason}</p>}
          {problem && <p className="note error" role="alert">{problem}</p>}
          {report && (
            <>
              <p className="facts">
                <span><strong>{pkr(report.totals.revenue)}</strong> revenue</span>
                <span><strong>{report.totals.orders}</strong> orders</span>
                <span><strong>{pkr(report.totals.average_order_value)}</strong> per order</span>
              </p>
              <div className="cols" role="img" aria-label="Revenue by month">
                {report.by_month.map((month) => (
                  <span key={month.month} title={`${month.month}: ${pkr(month.revenue)}`} style={{ height: `${(month.revenue / topMonth) * 100}%` }} />
                ))}
              </div>
              <ol className="tops">
                {report.top_products.slice(0, 3).map((product) => (
                  <li key={product.product}>{product.product}: {pkr(product.revenue)}</li>
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </Frame>
  );
}

mount(<TaskStatus />);
