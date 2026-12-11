// One tenant context per request (TENANCY.md, section 3).
//
// src/index.ts calls resolveTenant once, after the access token has been verified,
// and hands the result to every tool. Nothing in a tool call can change it:
// - the company comes only from the token's org_id claim, chosen when the user
//   connected. A token speaks for one company for its whole life; to work in
//   another company the user reconnects;
// - the membership and role are read from D1 on every request, so a removed member
//   is refused, and a demoted admin loses admin tools, on their very next call
//   (not when the token runs out);
// - the tier comes from the tenant registry (migrations/0002_tenant_registry.sql).
import { type Role, toRole } from "../identity";

export type Tier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string; // the company, from the verified token
  userId: string; // the person, from the verified token
  role: Role; // their role in that company, read from D1 on this request
  tier: Tier; // shared tables with RLS, or the company's own database
  databaseBinding: string | null; // a dedicated company's Hyperdrive binding name, else null
  requestId: string; // one per request, for logs and the tenant envelope
}

export type Resolved = { ok: true; context: TenantContext } | { ok: false; message: string };

// The member row and the registry row in one query. LEFT JOIN: no registry row
// means the shared tier. No member row means no access at all.
const RESOLVE_SQL =
  'SELECT m."role" AS role, t."tier" AS tier, t."databaseBinding" AS databaseBinding ' +
  'FROM "member" m LEFT JOIN "tenant" t ON t."organizationId" = m."organizationId" ' +
  'WHERE m."userId" = ? AND m."organizationId" = ?';

// The company's tier from the tenant registry alone, for background work that runs after the
// request has ended (the step 12 queue consumers), where there is no token to resolve. It does
// NOT check membership or role: a consumer that writes for a person re-checks those itself,
// right before the write (src/imports/consumer.ts).
const REGISTRY_SQL = 'SELECT "tier" AS tier, "databaseBinding" AS databaseBinding FROM "tenant" WHERE "organizationId" = ?';

export async function tierOf(db: D1Database, orgId: string): Promise<Pick<TenantContext, "tier" | "databaseBinding">> {
  const row = await db.prepare(REGISTRY_SQL).bind(orgId).first<{ tier: string | null; databaseBinding: string | null }>();
  // No registry row means the shared tier, exactly as in resolveTenant.
  return row?.tier === "dedicated" ? { tier: "dedicated", databaseBinding: row.databaseBinding } : { tier: "shared", databaseBinding: null };
}

export async function resolveTenant(db: D1Database, claims: Record<string, unknown>, orgClaim: string): Promise<Resolved> {
  const userId = typeof claims.sub === "string" && claims.sub ? claims.sub : undefined;
  const orgId = typeof claims[orgClaim] === "string" && claims[orgClaim] ? (claims[orgClaim] as string) : undefined;
  if (!userId || !orgId) {
    return { ok: false, message: "This token does not name a user and a company. Reconnect to sign in again." };
  }
  const row = await db
    .prepare(RESOLVE_SQL)
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; databaseBinding: string | null }>();
  if (!row) {
    return { ok: false, message: "You are not a member of this company any more. Reconnect and pick another company." };
  }
  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return {
    ok: true,
    context: {
      orgId,
      userId,
      role: toRole(row.role),
      tier,
      databaseBinding: tier === "dedicated" ? row.databaseBinding : null,
      requestId: crypto.randomUUID(),
    },
  };
}
