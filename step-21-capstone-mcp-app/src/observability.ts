// Step 17: what the server tells Cloudflare while it runs (OBSERVABILITY.md says where to read it).
//
// - Traces. Cloudflare traces every request on its own (fetch, D1, KV, Durable Objects, Queues), once
//   observability.traces is on in wrangler.jsonc. inSpan() adds our own spans inside that trace, so one
//   tool call shows as: the tool, its Neon transaction(s), and any queue send or Workflow start.
// - Logs. logToolCall() writes ONE JSON line per tool call. Workers Logs stores console output and
//   indexes the JSON fields, so "every failed create_purchase_order for company X today" is a query, not a grep.
//
// Never in a span or a log: secrets, tokens, connection strings, a tool's arguments or result, or
// personal data (names, emails, cities). IDs only (company, person, request, OAuth client), and an
// error's kind, never its message (src/safe-log.ts).
import * as workers from "cloudflare:workers";

type Value = string | number | boolean;
export type Attributes = Record<string, Value | null | undefined>;
// The part of the runtime's Span we use.
export type SpanLike = { setAttribute(key: string, value: Value): unknown };
type TracingLike = { enterSpan<T>(name: string, callback: (span: SpanLike) => T): T };

// The runtime's tracing API, from cloudflare:workers. A runtime without it (an older local one)
// means "no span", never an error: observability must not be able to break a tool.
const tracing = (workers as unknown as { tracing?: Partial<TracingLike> }).tracing;

function setAll(span: SpanLike, attributes: Attributes): void {
  for (const [key, value] of Object.entries(attributes)) if (value !== undefined && value !== null) span.setAttribute(key, value);
}

// Runs work inside a custom span named name, with the given attributes. The span ends when work settles;
// a thrown error is recorded by its kind only, and thrown on unchanged.
export async function inSpan<T>(name: string, attributes: Attributes, work: (span: SpanLike | undefined) => Promise<T>): Promise<T> {
  if (typeof tracing?.enterSpan !== "function") return work(undefined);
  return (tracing as TracingLike).enterSpan(name, async (span) => {
    setAll(span, attributes);
    try {
      return await work(span);
    } catch (error) {
      span.setAttribute("error", true);
      throw error;
    }
  });
}

// How a tool call ended, as the audit log counts it (src/audit.ts), plus "failed" for an exception
// the tool did not expect (a bug or an outage).
export type ToolOutcome = "ok" | "error" | "refused" | "confirmation_needed" | "cancelled" | "rate_limited" | "failed";

export type ToolCallLog = {
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  clientId: string | null; // the OAuth client: which app (Claude, ChatGPT...) made the call
  tier: string; // shared or dedicated database
  durationMs: number;
  outcome: ToolOutcome;
  errorType?: string; // tool_error, or an exception's kind such as DatabaseError:57014
  // Step 18: development, staging or production, and the Worker version (from the version_metadata binding).
  // After a release, filter the logs by versionId to compare the new version's outcomes with the old one's.
  environment?: string;
  versionId?: string;
};

export function logToolCall(entry: ToolCallLog): void {
  const line = { event: "tool_call", ...entry };
  if (entry.outcome === "failed") console.error(JSON.stringify(line));
  else console.log(JSON.stringify(line));
}
