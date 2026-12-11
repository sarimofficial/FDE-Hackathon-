// The MCP Events extension (step 15, io.modelcontextprotocol/events) on top of the outbox and CompanyEvents.
//
//   events/list         the two events, their arguments and payload schemas, and how each can be delivered
//   events/poll         the client asks "what happened since my cursor?" (read from the company's outbox)
//   events/subscribe    the client gives a webhook URL and secret; the server POSTs each new event to it
//   events/unsubscribe  the client stops a webhook subscription
//
// Push (events/stream) is not offered: it needs a stream held open, and this Worker keeps nothing open between
// requests. events/list says so per event ("delivery": poll and webhook).
//
// Who may do what (the tenant rules of step 7):
//   - The company and person come from the verified token (the caller), never from the request.
//   - Poll reads only the caller's company's outbox, under row-level security, and a cursor made for one
//     company is refused for another.
//   - A subscription is stored in the caller's company's object, keyed by the caller's user ID, so it can only
//     ever receive that company's events, and only its owner can refresh or remove it.
//
// The SDK carries these methods (it has no Events API for this revision), so they are written against the
// extension's specification, as src/tasks.ts does for tasks.
import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { z } from "zod";
import type { TenantContext } from "../tenancy/context";
import { type CompanyEvents, companyEventsFor, DEFAULT_TTL_MS, MAX_TTL_MS, MIN_TTL_MS } from "./company-events";
import { argumentsSchema, canonicalArguments, type EventArguments, type EventName, eventDefinitions, isEventName } from "./definitions";
import { decodeEventCursor, encodeEventCursor, eventsAfter, headOf } from "./outbox";
import { checkWebhookUrl, secretBytes, verifyEndpoint, type WebhookDeps } from "./webhook";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const POLL_INTERVAL_MS = 30_000;
export const MAX_POLL_EVENTS = 100;

// The extension's own error codes.
export const EVENT_ERRORS = { NotFound: -32023, ResourceExhausted: -32025, Unsupported: -32026, CallbackEndpointError: -32027 } as const;

export interface EventMethodDeps {
  caller: TenantContext;
  read: <T>(work: (pg: Client) => Promise<T>) => Promise<T>;
  companyEvents: DurableObjectNamespace<CompanyEvents>;
  webhook: WebhookDeps;
}

const Name = z.string().min(1).max(100);
const Args = z.record(z.string(), z.unknown()).optional();
const ListParams = z.object({ cursor: z.string().max(200).optional() });
const PollParams = z.object({
  name: Name,
  arguments: Args,
  cursor: z.string().max(200).nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
  maxEvents: z.number().int().min(1).optional(),
});
const SubscribeParams = z.object({
  name: Name,
  arguments: Args,
  delivery: z.object({ mode: z.string(), url: z.string().max(4096), secret: z.string().max(200).optional() }),
  cursor: z.string().max(200).nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
  ttlMs: z.number().int().positive().optional(),
});
const UnsubscribeParams = z.object({ name: Name, arguments: Args, delivery: z.object({ url: z.string().max(4096) }) });

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// The event's name and arguments, checked against its definition. An unknown event is NotFound (kind "event").
function eventAndArguments(name: string, raw: Record<string, unknown> | undefined): { name: EventName; args: EventArguments } {
  if (!isEventName(name)) throw new ProtocolError(EVENT_ERRORS.NotFound, `No event named "${name}". events/list shows the events.`, { kind: "event" });
  const parsed = argumentsSchema(name).safeParse(raw ?? {});
  if (!parsed.success) throw invalid(`Invalid arguments for ${name}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  return { name, args: parsed.data as EventArguments };
}

export function registerEventMethods(mcp: McpServer, deps: EventMethodDeps): void {
  const { caller, read } = deps;
  const server = mcp.server;
  const register = server.setRequestHandler.bind(server) as unknown as (
    method: string,
    schemas: { params: z.ZodType },
    handler: (params: unknown, ctx: ServerContext) => Promise<unknown>,
  ) => void;

  // A database failure is an internal error with words the client can show; the detail stays in the log.
  async function fromOutbox<T>(work: (pg: Client) => Promise<T>): Promise<T> {
    try {
      return await read(work);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      console.error(`events: database error ${typeof code === "string" ? code : "unknown"}`);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database could not answer just now. Try again in a moment.");
    }
  }

  async function position(cursor: string | null | undefined): Promise<number | null> {
    if (cursor === null || cursor === undefined) return null;
    const seq = await decodeEventCursor(caller.orgId, cursor);
    if (seq === null) throw invalid("That cursor is not valid here. Start again without a cursor.");
    return seq;
  }

  register("events/list", { params: ListParams }, async () => {
    // Two events: one page, so no nextCursor.
    return { events: eventDefinitions() };
  });

  register("events/poll", { params: PollParams }, async (params) => {
    const input = PollParams.parse(params);
    const { name, args } = eventAndArguments(input.name, input.arguments);
    const after = await position(input.cursor);
    const limit = Math.min(input.maxEvents ?? 50, MAX_POLL_EVENTS);
    // No cursor: start from now. The answer is the current position and no events.
    if (after === null) {
      const head = await fromOutbox((pg) => headOf(pg, caller.orgId));
      return { events: [], cursor: await encodeEventCursor(caller.orgId, head), truncated: false, hasMore: false, nextPollMs: POLL_INTERVAL_MS };
    }
    const rows = await fromOutbox((pg) => eventsAfter(pg, caller.orgId, name, after, args.min_total ?? null, limit + 1));
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    // maxAgeMs: older events are skipped, and the answer says something was skipped.
    const oldest = input.maxAgeMs === undefined ? null : Date.now() - input.maxAgeMs;
    const fresh = oldest === null ? page : page.filter((row) => new Date(row.created_at).getTime() >= oldest);
    const last = page.at(-1)?.seq ?? after;
    return {
      events: await Promise.all(
        fresh.map(async (row) => ({
          eventId: row.event_id,
          name: row.name,
          timestamp: new Date(row.created_at).toISOString(),
          data: row.data,
          cursor: await encodeEventCursor(caller.orgId, row.seq),
        })),
      ),
      cursor: await encodeEventCursor(caller.orgId, last),
      truncated: fresh.length < page.length,
      hasMore,
      nextPollMs: hasMore ? 0 : POLL_INTERVAL_MS,
    };
  });

  register("events/subscribe", { params: SubscribeParams }, async (params) => {
    const input = SubscribeParams.parse(params);
    const { name, args } = eventAndArguments(input.name, input.arguments);
    if (input.delivery.mode !== "webhook") {
      throw new ProtocolError(EVENT_ERRORS.Unsupported, `Delivery "${input.delivery.mode}" is not offered. Use "webhook", or events/poll.`, { delivery: ["poll", "webhook"] });
    }
    if (!input.delivery.secret || !secretBytes(input.delivery.secret)) {
      throw invalid('The webhook secret must be "whsec_" followed by the base64 of 24 to 64 random bytes.');
    }
    // OUR check of the URL (https, a public host, see src/events/webhook.ts), before anything is stored or sent.
    const url = await checkWebhookUrl(input.delivery.url, deps.webhook.resolve);
    if (!url.ok) throw invalid(url.reason);
    const after = await position(input.cursor);
    const ttlMs = Math.min(Math.max(input.ttlMs ?? DEFAULT_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
    const key = { userId: caller.userId, url: url.url.toString(), name, args: canonicalArguments(args) };
    const objects = companyEventsFor(deps.companyEvents, caller);

    // A NEW subscription must first prove the endpoint wants these events (the verification challenge).
    // A refresh of the caller's own existing subscription does not ask again.
    if (!(await objects.find(key))) {
      const verified = await verifyEndpoint(key.url, input.delivery.secret, "pending", deps.webhook);
      if (!verified.ok) throw new ProtocolError(EVENT_ERRORS.CallbackEndpointError, verified.reason, { reason: "challenge_failed" });
    }
    const saved = await objects.save(key, input.delivery.secret, ttlMs);
    if (!saved.ok) {
      throw new ProtocolError(
        EVENT_ERRORS.ResourceExhausted,
        saved.reason === "person_limit" ? "You already have the most webhook subscriptions one person may have. Remove one first." : "This company already has the most webhook subscriptions it may have.",
      );
    }
    // Delivery starts from now. If the client gave an older cursor, the events after it are not replayed over
    // the webhook (events/poll returns them), and truncated says so.
    const head = await fromOutbox((pg) => headOf(pg, caller.orgId));
    return {
      id: saved.subscription.id,
      refreshBefore: new Date(saved.subscription.expiresAt).toISOString(),
      cursor: await encodeEventCursor(caller.orgId, head),
      truncated: after !== null && after < head,
    };
  });

  register("events/unsubscribe", { params: UnsubscribeParams }, async (params) => {
    const input = UnsubscribeParams.parse(params);
    const { name, args } = eventAndArguments(input.name, input.arguments);
    let url: string;
    try {
      url = new URL(input.delivery.url).toString();
    } catch {
      throw invalid("The webhook URL is not a valid URL.");
    }
    // Only the caller's own subscription can match: the key carries the caller's user ID.
    const removed = await companyEventsFor(deps.companyEvents, caller).remove({ userId: caller.userId, url, name, args: canonicalArguments(args) });
    if (!removed) throw new ProtocolError(EVENT_ERRORS.NotFound, "You have no such subscription.", { kind: "subscription" });
    return {};
  });

  // The extension is advertised to every caller. ChatGPT's Events page also looks for a top-level "events"
  // capability, so both are declared; neither changes what a client is allowed to do.
  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} }, events: {} } as Parameters<typeof server.registerCapabilities>[0]);
}
