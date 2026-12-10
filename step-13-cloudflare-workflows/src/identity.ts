// Roles and memberships, read from Better Auth's tables in D1. The full tenant
// context for a request is built in src/tenancy/context.ts.

export type Role = "admin" | "member";

// Better Auth stores a role as text, and a member can hold several ("admin,member").
// "owner" is Better Auth's built-in top role; this server treats it like admin.
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The caller's current role in that company, or null if they are no longer a member.
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

// The IDs of every company the user belongs to.
export async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?')
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}
