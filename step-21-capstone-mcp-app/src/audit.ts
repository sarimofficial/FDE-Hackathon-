// Step 16: the audit log of tool calls (db/migrations/0004_audit_log.sql).
//
// Every tool call writes one row: who (the person's user ID, or a named service identity), through which client
// app, which tool, when (the database's clock), how it ended, and the request ID that ties it to the Worker's logs.
// Never the arguments or the result: they can hold emails, CSV text and names, and secrets would hide there too.
// The row goes through forTenant like every other write, so row-level security keeps it inside the company.
import type { Client } from "pg";

export type AuditOutcome = "ok" | "error" | "refused" | "confirmation_needed" | "cancelled" | "rate_limited";

export interface AuditEntry {
  actorKind: "person" | "service";
  actor: string; // a user ID, or a service identity such as "outbox-sweep"
  clientId: string | null; // the OAuth client app (the token's azp), for a person
  tool: string;
  outcome: AuditOutcome;
  requestId: string;
}

export const AUDIT_INSERT_SQL =
  "INSERT INTO public.audit_log (org_id, actor_kind, actor, client_id, tool, outcome, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7)";

export const AUDIT_RECENT_SQL =
  "SELECT at, actor_kind, actor, client_id, tool, outcome, request_id FROM public.audit_log WHERE org_id = $1 ORDER BY id DESC LIMIT $2";

export async function recordAudit(pg: Client, orgId: string, entry: AuditEntry): Promise<void> {
  await pg.query(AUDIT_INSERT_SQL, [orgId, entry.actorKind, entry.actor, entry.clientId?.slice(0, 300) ?? null, entry.tool, entry.outcome, entry.requestId]);
}

// How a tool call ended, from its result alone (the result is never stored).
export function outcomeOf(result: unknown): AuditOutcome {
  const value = result as
    | { resultType?: string; isError?: boolean; structuredContent?: { confirmation?: string }; content?: { text?: string }[] }
    | undefined;
  if (value?.resultType === "input_required") return "confirmation_needed";
  if (!value?.isError) return "ok";
  const confirmation = value.structuredContent?.confirmation;
  if (confirmation === "needed") return "confirmation_needed";
  if (confirmation === "cancelled") return "cancelled";
  if (confirmation === "refused") return "refused";
  const text = value.content?.[0]?.text ?? "";
  if (text.startsWith("Forbidden (403)")) return "refused";
  if (text.startsWith("Rate limit:")) return "rate_limited";
  return "error";
}
