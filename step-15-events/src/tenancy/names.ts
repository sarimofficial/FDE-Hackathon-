// Tenant-scoped names (TENANCY.md, section 3). Every KV key, cache entry and Durable
// Object name the server makes starts with the company, built here from the tenant
// context, never from tool input. Later steps reuse these: Durable Objects (step 11),
// queue messages (12), Workflow runs (13), tasks (14) and events (15).
import type { TenantContext } from "./context";

// A part of a name: letters, digits, "_", "-" and ".". No ":" (the separator), so a
// part can never forge another company's prefix, such as "x:org:other-company".
const PART = /^[A-Za-z0-9_.-]{1,128}$/;

// For code that gets a company or user ID from outside (a queue message) and must refuse an
// unsafe one before using it.
export function isTenantPart(value: string): boolean {
  return PART.test(value);
}

function checked(kind: string, value: string): string {
  if (!PART.test(value)) throw new Error(`Not a safe ${kind} for a tenant name.`);
  return value;
}

// A KV key or cache key: org:<orgId>:<part>:<part>...
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("A tenant key needs at least one part after the company.");
  return ["org", checked("company ID", ctx.orgId), ...parts.map((part) => checked("key part", part))].join(":");
}

// A Durable Object name for one person in one company: org:<orgId>:user:<userId>.
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${checked("company ID", ctx.orgId)}:user:${checked("user ID", ctx.userId)}`;
}

// A Durable Object name for state shared by the whole company: org:<orgId>.
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${checked("company ID", ctx.orgId)}`;
}

// Carried with every queue message, Workflow run, task and event. The handler that
// receives it re-checks the person's membership and role before it acts (the person
// may have been removed or demoted since the work began).
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function envelopeFor(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
