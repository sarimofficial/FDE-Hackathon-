// Step 20: the plan and usage check every tool call goes through (src/server.ts calls it from the one wrapper all
// tools are registered through, so a tool added later cannot skip it).
import type { TenantContext } from "../tenancy/context";
import { checkoutUrl, CHECKOUT_LINK_TTL_SECONDS, mintCheckoutTicket } from "./checkout-link";
import { type CompanyPlan, effectivePlan, type PaidPlanId, periodEnd, periodOf, type Plan, PLANS } from "./plans";
import { type CompanyUsage, companyUsageFor } from "./usage";

export interface BillingServices {
  usage: DurableObjectNamespace<CompanyUsage>;
  // Reads the company's plan from Neon (src/billing/store.ts readPlan, on the shared database).
  planFor: (caller: Pick<TenantContext, "orgId">) => Promise<CompanyPlan>;
  // False on a deployment listed where selling is not allowed (ChatGPT's directory, DISTRIBUTION.md): the limits
  // still apply, but no answer shows plans, prices or an upgrade link.
  upgradeLinks: boolean;
  now?: () => Date;
}

export type Charge =
  | { ok: true; company: CompanyPlan; plan: Plan; used: number; limit: number }
  | { ok: false; company: CompanyPlan; plan: Plan; used: number; limit: number; resetsAt: string };

export interface Meter {
  charge(units: number): Promise<Charge>;
  status(): Promise<{ company: CompanyPlan; plan: Plan; used: number; limit: number; period: string; resetsAt: string }>;
}

export function meterFor(billing: BillingServices, caller: Pick<TenantContext, "orgId">): Meter {
  const stub = companyUsageFor(billing.usage, caller);
  const now = () => billing.now?.() ?? new Date();
  return {
    async charge(units) {
      const at = now();
      const period = periodOf(at);
      let verdict = await stub.charge(units, period, at.getTime());
      // No fresh copy of the plan in the object: read it from Neon, then charge again with it.
      if (verdict.kind === "need_plan") verdict = await stub.charge(units, period, at.getTime(), await billing.planFor(caller));
      if (verdict.kind === "need_plan") throw new Error("the usage object did not take the plan");
      const plan = effectivePlan(verdict.company);
      if (verdict.kind === "ok") return { ok: true, company: verdict.company, plan, used: verdict.used, limit: verdict.limit };
      return { ok: false, company: verdict.company, plan, used: verdict.used, limit: verdict.limit, resetsAt: periodEnd(at) };
    },
    async status() {
      const at = now();
      const period = periodOf(at);
      // get_my_plan always reads Neon, so it shows a plan Stripe just changed.
      const [company, used] = await Promise.all([billing.planFor(caller), stub.used(period)]);
      const plan = effectivePlan(company);
      return { company, plan, used, limit: plan.monthlyUnits, period, resetsAt: periodEnd(at) };
    },
  };
}

// The plans above the company's current one, cheapest first.
export function upgradesFrom(plan: Plan): PaidPlanId[] {
  return (["pro", "team"] as const).filter((id) => PLANS[id].monthlyUnits > plan.monthlyUnits);
}

// An upgrade link for an owner or admin, or null (links off, no key, or nothing to upgrade to).
export async function upgradeLinkFor(
  options: { key: string | undefined; baseUrl: string; enabled: boolean },
  caller: Pick<TenantContext, "orgId" | "userId" | "role">,
  plan: PaidPlanId,
  now: Date,
): Promise<{ url: string; expiresAt: string } | null> {
  if (!options.enabled || !options.key || caller.role !== "admin") return null;
  const seconds = Math.floor(now.getTime() / 1000);
  const token = await mintCheckoutTicket(options.key, caller, plan, seconds);
  return { url: checkoutUrl(options.baseUrl, token), expiresAt: new Date((seconds + CHECKOUT_LINK_TTL_SECONDS) * 1000).toISOString() };
}
