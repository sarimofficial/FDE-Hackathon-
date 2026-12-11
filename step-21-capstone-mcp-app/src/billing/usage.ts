// CompanyUsage: one Durable Object per company (named org:<orgId>), counting the company's units this month.
//
// Why a Durable Object and not a Neon row: every request for one name reaches this one object, and its methods
// below are synchronous SQL (no await between the read and the write), so it handles one charge at a time. Twenty
// tool calls at once are counted one after another, and the twentieth cannot slip past the limit because it read
// the count before the nineteenth wrote it. It is named from the verified company only (src/tenancy/names.ts), so
// one company's usage can never count against another's.
//
// It also keeps the company's plan for a few minutes, so a tool call does not have to read Neon for it every time.
// Neon (company_plan) stays the source of truth: when Stripe's webhook changes the plan it tells this object to
// forget its copy (forgetPlan), and a copy older than PLAN_CACHE_MS is read again anyway.
import { DurableObject } from "cloudflare:workers";
import { companyObjectName } from "../tenancy/names";
import type { TenantContext } from "../tenancy/context";
import { type CompanyPlan, effectivePlan, PLAN_IDS, type PlanId, type PlanStatus } from "./plans";

export const PLAN_CACHE_MS = 5 * 60_000;

export type ChargeVerdict =
  | { kind: "need_plan" } // no fresh copy of the plan here: read it from Neon and charge again with it
  | { kind: "ok"; company: CompanyPlan; used: number; limit: number }
  | { kind: "over"; company: CompanyPlan; used: number; limit: number };

export class CompanyUsage extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS usage (period TEXT PRIMARY KEY, used INTEGER NOT NULL)");
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS plan_copy (id INTEGER PRIMARY KEY CHECK (id = 1), plan TEXT NOT NULL, status TEXT NOT NULL, loaded_at INTEGER NOT NULL)",
      );
    });
  }

  // Spends `units` of this month's limit if they fit, and says how much is used. All or nothing: a charge that
  // would go over the limit spends nothing. `company` is the plan just read from Neon; without it the copy kept
  // here is used, or need_plan is returned when there is no fresh copy.
  charge(units: number, period: string, now: number, company?: CompanyPlan): ChargeVerdict {
    const plan = company ?? this.planCopy(now);
    if (!plan) return { kind: "need_plan" };
    if (company) this.keepPlan(company, now);
    const sql = this.ctx.storage.sql;
    // Older months are no longer needed: the counter starts again at 0 every month.
    sql.exec("DELETE FROM usage WHERE period <> ?", period);
    const used = sql.exec<{ used: number }>("SELECT used FROM usage WHERE period = ?", period).toArray()[0]?.used ?? 0;
    const limit = effectivePlan(plan).monthlyUnits;
    if (used + Math.max(0, units) > limit) return { kind: "over", company: plan, used, limit };
    sql.exec("INSERT INTO usage (period, used) VALUES (?, ?) ON CONFLICT (period) DO UPDATE SET used = excluded.used", period, used + Math.max(0, units));
    return { kind: "ok", company: plan, used: used + Math.max(0, units), limit };
  }

  // This month's units, without spending any.
  used(period: string): number {
    return this.ctx.storage.sql.exec<{ used: number }>("SELECT used FROM usage WHERE period = ?", period).toArray()[0]?.used ?? 0;
  }

  // Called after Stripe's webhook has changed the plan in Neon: the next charge reads it from Neon again.
  forgetPlan(): void {
    this.ctx.storage.sql.exec("DELETE FROM plan_copy");
  }

  private planCopy(now: number): CompanyPlan | null {
    const row = this.ctx.storage.sql
      .exec<{ plan: string; status: string; loaded_at: number }>("SELECT plan, status, loaded_at FROM plan_copy WHERE id = 1")
      .toArray()[0];
    if (!row || now - row.loaded_at >= PLAN_CACHE_MS || row.loaded_at > now) return null;
    if (!(PLAN_IDS as readonly string[]).includes(row.plan)) return null;
    return { plan: row.plan as PlanId, status: row.status as PlanStatus };
  }

  private keepPlan(company: CompanyPlan, now: number): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO plan_copy (id, plan, status, loaded_at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET plan = excluded.plan, status = excluded.status, loaded_at = excluded.loaded_at",
      company.plan,
      company.status,
      now,
    );
  }
}

// The object for one company. The name comes only from the verified tenant context or a checked lookup.
export function companyUsageFor(namespace: DurableObjectNamespace<CompanyUsage>, ctx: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyUsage> {
  return namespace.get(namespace.idFromName(companyObjectName(ctx)));
}
