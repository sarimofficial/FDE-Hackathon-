// Companies, invitations and members, in Better Auth's own D1 tables (step 07, prompt 5).
//
// Why the tools write D1 directly instead of calling Better Auth's
// /organization/invite-member and /organization/remove-member: those endpoints need
// a browser session, and an MCP call carries an OAuth access token instead. So the
// tools write the same rows, in the same shape, that the organization plugin writes:
// - an invitation row (status "pending", an opaque random ID, an expiry), which the
//   invited person accepts on /accept-invitation through Better Auth's own
//   /organization/accept-invitation. That endpoint checks the ID, the status, the
//   expiry and that the signed-in user's email is the invited one, then adds the member;
// - deleting a member row. src/tenancy/context.ts re-reads membership on every
//   request, so a removed person's next call is refused (403).
// Every statement is scoped by the company from the verified context, never input.
import { type Role, toRole } from "./identity";
import type { TenantContext } from "./tenancy/context";

export const INVITATION_DAYS = 7;

// SQL that is true when a stored role (possibly "admin,member") counts as admin.
// Better Auth's "owner" counts as admin, matching toRole in src/identity.ts.
const IS_ADMIN = `(',' || replace("role", ' ', '') || ',' LIKE '%,admin,%' OR ',' || replace("role", ' ', '') || ',' LIKE '%,owner,%')`;

export class MemberError extends Error {}

export interface Company {
  name: string;
  role: Role;
  current: boolean;
}

// Every company the user belongs to, marking the one this connection speaks for.
export async function companiesFor(db: D1Database, ctx: Pick<TenantContext, "userId" | "orgId">): Promise<Company[]> {
  const { results } = await db
    .prepare(
      'SELECT o."id" AS id, o."name" AS name, m."role" AS role FROM "member" m ' +
        'JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ? ORDER BY o."name" LIMIT 100',
    )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((row) => ({ name: row.name, role: toRole(row.role), current: row.id === ctx.orgId }));
}

export interface Invitation {
  invitationId: string;
  email: string;
  role: Role;
  expiresAt: string;
  alreadyExisted: boolean;
}

// Invite an email address to the caller's company. Calling it again for the same
// email and role returns the invitation that is still pending, not a second one.
export async function inviteMember(
  db: D1Database,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  email: string,
  role: Role,
): Promise<Invitation> {
  const address = email.trim().toLowerCase();
  const member = await db
    .prepare('SELECT 1 AS found FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? AND lower(u."email") = ?')
    .bind(ctx.orgId, address)
    .first();
  if (member) throw new MemberError(`${address} is already a member of this company.`);

  const now = new Date();
  // Better Auth stores dates in D1 as ISO strings, so they compare as text.
  const pending = await db
    .prepare(
      'SELECT "id", "role", "expiresAt" FROM "invitation" WHERE "organizationId" = ? AND lower("email") = ? ' +
        'AND "status" = \'pending\' AND "expiresAt" > ? ORDER BY "createdAt" DESC LIMIT 1',
    )
    .bind(ctx.orgId, address, now.toISOString())
    .first<{ id: string; role: string; expiresAt: string }>();
  if (pending) {
    if (toRole(pending.role) !== role) {
      throw new MemberError(
        `${address} already has a pending invitation as ${toRole(pending.role)}, valid until ${pending.expiresAt}. ` +
          "They can accept that one; a different role can be given after it expires.",
      );
    }
    return { invitationId: pending.id, email: address, role, expiresAt: pending.expiresAt, alreadyExisted: true };
  }

  // An opaque random ID, like Better Auth's own: the link is what lets the person in,
  // together with signing in as this email.
  const invitationId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db
    .prepare(
      'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") ' +
        "VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
    )
    .bind(invitationId, ctx.orgId, address, role, expiresAt, now.toISOString(), ctx.userId)
    .run();
  return { invitationId, email: address, role, expiresAt, alreadyExisted: false };
}

// Remove someone from the caller's company by email. Refuses removing yourself and
// removing the company's last admin. The last-admin rule is inside the DELETE itself,
// so two admins removing each other at the same moment cannot both succeed.
export async function removeMember(db: D1Database, ctx: Pick<TenantContext, "orgId" | "userId">, email: string): Promise<{ email: string; role: Role }> {
  const address = email.trim().toLowerCase();
  const target = await db
    .prepare(
      'SELECT m."id" AS id, m."userId" AS userId, m."role" AS role FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'WHERE m."organizationId" = ? AND lower(u."email") = ?',
    )
    .bind(ctx.orgId, address)
    .first<{ id: string; userId: string; role: string }>();
  // The same answer whether the person does not exist or belongs to another company.
  if (!target) throw new MemberError(`${address} is not a member of this company.`);
  if (target.userId === ctx.userId) {
    throw new MemberError("You cannot remove yourself. Ask another admin of this company to do it.");
  }
  const result = await db
    .prepare(
      `DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ? AND (NOT ${IS_ADMIN} OR ` +
        `(SELECT count(*) FROM "member" WHERE "organizationId" = ? AND ${IS_ADMIN}) > 1)`,
    )
    .bind(target.id, ctx.orgId, ctx.orgId)
    .run();
  if (result.meta.changes !== 1) {
    // Either the last admin, or someone removed them a moment ago.
    if (toRole(target.role) !== "admin") throw new MemberError(`${address} is not a member of this company.`);
    throw new MemberError(`${address} is the company's last admin. Make someone else an admin first.`);
  }
  return { email: address, role: toRole(target.role) };
}
