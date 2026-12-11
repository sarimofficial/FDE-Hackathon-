// Step 20: the MyPlan widget, shown by get_my_plan. It shows the company's plan, this month's usage against the
// limit, and (for an owner or admin, where upgrades are offered) one button per bigger plan. A button only OPENS a
// link outside the chat (app.openLink): the checkout itself happens on Stripe's own page, never in this widget.
import { Frame, mount, useWidget } from "../shared/widget";
import "./my-plan.css";

interface Upgrade {
  plan: string;
  title: string;
  monthly_units: number;
  price_usd: number;
  url: string | null;
}
interface MyPlan {
  plan: string;
  title: string;
  status: string;
  used: number;
  limit: number;
  percent: number;
  resets_at: string;
  background: boolean;
  upgrades: Upgrade[];
  upgrade_note: string | null;
}

function MyPlanWidget() {
  const state = useWidget<MyPlan>("MyPlan");
  const data = state.data;
  return (
    <Frame title="Your plan" state={state}>
      {data && (
        <>
          <p className="plan-name">
            <strong>{data.title}</strong>
            {data.status !== "active" && <span className="badge">{data.status === "past_due" ? "payment overdue" : "cancelled"}</span>}
          </p>
          <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={data.limit} aria-valuenow={data.used} aria-label="Units used this month">
            <div className={data.percent >= 90 ? "fill high" : "fill"} style={{ width: `${data.percent}%` }} />
          </div>
          <p className="note">
            {data.used.toLocaleString("en-US")} of {data.limit.toLocaleString("en-US")} units used this month ({data.percent}%). Resets on{" "}
            {data.resets_at.slice(0, 10)}.
          </p>
          <p className="note">Background imports and reports: {data.background ? "included" : "not included"}.</p>
          {data.upgrades.length > 0 && (
            <div className="upgrades">
              {data.upgrades.map((upgrade) => (
                <button
                  key={upgrade.plan}
                  type="button"
                  disabled={!upgrade.url || !state.app}
                  onClick={() => upgrade.url && state.app?.openLink({ url: upgrade.url })}
                >
                  Upgrade to {upgrade.title}: {upgrade.monthly_units.toLocaleString("en-US")} units, ${upgrade.price_usd}/month
                </button>
              ))}
            </div>
          )}
          {data.upgrade_note && <p className="note">{data.upgrade_note}</p>}
        </>
      )}
    </Frame>
  );
}

mount(<MyPlanWidget />);
