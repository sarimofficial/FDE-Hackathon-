// Who is calling: worked out once per request from the verified access token,
// then handed to the tools. Tools never take a user or company ID as input.

export type Role = "admin" | "member";

export interface Caller {
  userId: string;
  orgId: string; // the company picked when the user connected, read from the token
  role: Role; // read from the member table on every request, so a change applies on the next call
}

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

// Every KV key starts with the company, then the user, so one user's list can
// never include another user's notes: org:<orgId>:user:<userId>:note:<noteId>
export function notesPrefix(caller: Caller): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}
