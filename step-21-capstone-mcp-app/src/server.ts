import { inputRequired, inputResponse, McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { type AuditOutcome, outcomeOf, recordAudit } from "./audit";
import { clientCanElicitUrl, ConfirmationFields, confirmationCodec, confirmFirst, MIN_KEY_LENGTH } from "./confirm";
import { errorKind } from "./safe-log";
import { inSpan, logToolCall, type ToolOutcome } from "./observability";
import { scopeChallengeFor, scopesFor } from "./scopes";
import { COMPANY_TEXT_TOOLS, DATA_NOTICE, quoted, withoutHiddenCharacters } from "./untrusted";
import { toRole } from "./identity";
import {
  addProduct,
  addSupplier,
  approvePurchaseOrder,
  cancelPurchaseOrder,
  createPurchaseOrder,
  dashboard,
  getPurchaseOrder,
  InventoryInputError,
  listMovements,
  listPurchaseOrders,
  listStock,
  listSuppliers,
  MAX_LIST,
  MAX_PO_LINES,
  MOVEMENT_KINDS,
  nextStepFor,
  PO_STATUSES,
  type PurchaseOrder,
  receivePurchaseOrder,
  recordCount,
  recordMovement,
  reorderForm,
  STOCK_STATUSES,
  UNITS,
  updateProduct,
} from "./inventory";
import { companiesFor, INVITATION_DAYS, inviteMember, MemberError, removeMember } from "./members";
import { cachedSettings, cacheSettings, forgetSettings, readSettings, Settings, writeSettings } from "./settings";
import { forTenant } from "./tenant";
import type { TenantContext } from "./tenancy/context";
import { registerWidgets, WIDGETS } from "./widgets";
import { type UserState, userStateFor } from "./user-state";
import { type BillingServices, meterFor, upgradeLinkFor, upgradesFrom } from "./billing/meter";
import { FREE_TOOLS, type PaidPlanId, percent, PLANS, type Plan } from "./billing/plans";
import { RATE_LIMIT, READ_RATE_LIMIT } from "./user-state";

// Stockroom Inventory (step 21): an MCP server for a small distributor's stockroom. Staff and managers ask Claude or
// ChatGPT about stock, suppliers and purchase orders, and the right screen appears in the chat. Every tool:
// - runs only SQL written and reviewed in src/inventory.ts and src/settings.ts (the model never sends SQL),
// - goes through forTenant (src/tenant.ts), which sets the caller's company, from the verified token, for one
//   transaction; row-level security then hides and refuses every other company's rows,
// - connects as stockroom_app, which may read the inventory tables, add rows and change only the columns a tool
//   changes (no DELETE, no TRUNCATE, no schema change, no BYPASSRLS).


// A value in a row: text, a number, a yes/no or empty.
const Cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const Rows = z.array(z.record(z.string(), Cell));

// Step 16: a real calendar day from 2000 on. Date.parse alone accepts 2026-02-31 (it rolls over to March), so the
// day is parsed and printed back: a date that does not round-trip does not exist.
const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Use a date like 2026-11-01 (YYYY-MM-DD)." })
  .refine((value) => {
    const day = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
  }, { error: "Not a real date." })
  .refine((value) => value >= "2000-01-01", { error: "Use a date from 2000-01-01 on." });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Adds new rows (a movement, a product, a purchase order); changes or removes nothing, but calling it twice adds twice.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// Sets values; calling it again with the same values changes nothing more.
const SETS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Takes something away (a person's access).
const REMOVES_DATA = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
// Step 16: replaces something, so the old version is gone (a policy document's rules). The same input again changes nothing.
const REPLACES_DATA = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;


// A recoverable error: the model reads the text and can try something else.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// Step 16: the untrusted-data notice (src/untrusted.ts), as its own last text block, so the result's own text and
// structuredContent stay exactly as they were. Not on errors, input requests or task handles.
function withDataNotice(result: unknown): unknown {
  const value = result as { isError?: boolean; resultType?: string; content?: unknown[] } | undefined;
  if (!value || value.isError || value.resultType !== undefined || !Array.isArray(value.content)) return result;
  return { ...value, content: [...value.content, { type: "text" as const, text: DATA_NOTICE }] };
}

// What may be logged from an SDK error: only the requestState refusal reason (mac, expired, bind), never a message
// that could quote a request.
function safeDetail(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : "";
  const match = /^requestState verification rejected (\S+): (malformed|mac|expired|bind|no confirmation key)$/.exec(message);
  return match ? `requestState rejected on ${match[1]}: ${match[2]}` : undefined;
}

// Database problems are reported to the model in general terms, so table internals
// and connection details never reach a chat. The log gets only Postgres's error code
// and constraint name, never its message or detail: those can quote row values
// (for example "Key (org_id, email)=(...) already exists"), and rows stay out of logs.
function databaseError(tool: string, error: unknown) {
  const pgError = error as { code?: unknown; constraint?: unknown };
  const code = typeof pgError?.code === "string" ? pgError.code : "unknown";
  const constraint = typeof pgError?.constraint === "string" ? ` (${pgError.constraint})` : "";
  console.error(`${tool} failed: Postgres error ${code}${constraint}`);
  return toolError("The inventory database could not answer just now. Try again in a moment.");
}

// The unit rule every tool that returns money repeats, because it must hold on every call
// and a client that does not load the skills still sees the descriptions. The company's
// currency is a setting (src/settings.ts), so no description may name one. The setting only
// relabels amounts; nothing is converted (see update_company_settings).
const AMOUNTS_NOTE =
  "Amounts are in the company's currency (PKR until a manager changes it; get_company_settings says which) and are never converted.";

// Called once per request, for one verified caller: the tenant context from
// src/tenancy/context.ts (company, person, role, tier). db is D1 (companies and
// members); inventoryDb is the connection string for Neon as stockroom_app
// (env.HYPERDRIVE.connectionString in production).
// services: the settings cache (Workers KV) and this server's public address (for
// invitation links).
export interface ServerServices {
  cache: KVNamespace;
  baseUrl: string;
  // The UserState Durable Object namespace (src/user-state.ts): each person's rate limits and spent confirmations.
  userStates: DurableObjectNamespace<UserState>;
  // Step 16: the HMAC key that seals confirmations (the CONFIRMATION_KEY Wrangler secret, src/confirm.ts). Without
  // it (or with one shorter than 32 bytes) every destructive tool refuses: confirmations fail closed.
  confirmationKey?: string;
  // Step 16: the OAuth client app holding the token (its azp claim), for the audit log. Not a secret.
  clientId?: string | null;
  // Step 16: the scopes in the verified token. The SDK's requireScopes checks them before a tool runs (an HTTP
  // 403 insufficient_scope); the tool wrapper checks them again, so a transport that skipped that check
  // cannot open a tool. Left out only by tests that do not exercise scopes.
  grantedScopes?: readonly string[];
  // Step 18: which environment and which uploaded version of the Worker served the call, for the tool_call log
  // line. During a gradual rollout two versions serve traffic at once; this is how the logs tell them apart.
  release?: { environment: string; versionId: string | null };
  // Step 20: the company's plan and its monthly usage (src/billing/), checked at the start of every tool call.
  billing: BillingServices;
}

// The same refusal for every manager-only tool. The role comes from D1 on this request: a manager is a company owner
// or admin in Better Auth, and staff are its members (src/identity.ts maps them to admin and member).
function adminOnly(caller: TenantContext, action: string) {
  return caller.role === "admin"
    ? null
    : toolError(`Forbidden (403): only managers (the company's owners and admins) can ${action}. Your role in this company is staff.`);
}

export function createServer(db: D1Database, inventoryDb: string, caller: TenantContext, services: ServerServices): McpServer {
  // Step 16: the seal for confirmations, bound to THIS caller's company and person (src/confirm.ts, bindValue).
  const key = services.confirmationKey;
  const codec = key !== undefined && new TextEncoder().encode(key).byteLength >= MIN_KEY_LENGTH ? confirmationCodec(key, caller) : null;
  const server = new McpServer(
    { name: "learn-mcp-step-21", version: "1.0.0" },
    {
      // Every requestState a client sends back is checked here, before any handler runs: the MAC (not changed),
      // the expiry and the bind tag (this company and this person). Any failure is refused with -32602 and the
      // handler never runs. The handler then checks the tool and the arguments (src/confirm.ts).
      // A refusal here is audited too. The SDK has not looked up the tool yet, so the row names the method
      // (tools/call); the Worker log line with the same request ID says why (mac, expired or bind).
      requestState: {
        verify: async (state, ctx) => {
          try {
            if (!codec) throw new Error("no confirmation key");
            return await codec.verify(state, ctx);
          } catch (error) {
            await audited((ctx as ServerContext).mcpReq?.method ?? "request", null, "refused");
            throw error;
          }
        },
      },
    },
  );
  // The SDK reports why a requestState was refused only here: the reason (mac, expired, bind) goes to the log.
  server.server.onerror = (error) => console.error(JSON.stringify({ event: "mcp_error", requestId: caller.requestId, error: errorKind(error), detail: safeDetail(error) }));
  const userState = userStateFor(services.userStates, caller);

  // Destructive and irreversible tools ask the person first (src/confirm.ts). The nonce is spent in their UserState object.
  const confirmDeps = { codec, redeem: (nonce: string, expiresAt: number) => userState.redeemConfirmation(nonce, expiresAt) };
  const confirmed = (tool: string, args: Record<string, unknown>, ctx: unknown, word: string, action: string) =>
    confirmFirst({ tool, args, ctx: ctx as ServerContext, word, action }, confirmDeps);

  // The write-tool rate limit (step 11). Every tool that is not read-only first spends one of
  // this person's 20 write calls per minute in their UserState object, so a script cannot
  // hammer the write tools, and a tool added later cannot forget the check: it is applied
  // here, to every registration, from the tool's own readOnlyHint. If the object cannot be
  // reached the call is refused (fail closed) and nothing has changed.
  // A refusal by a limit: the answer to send, and whether to audit it. Step 16: only the first refusal in a minute
  // is written to the audit log; the rest of a flood is a Worker log line, so refused calls never load Neon.
  type Limited = { result: ReturnType<typeof toolError>; audit: boolean } | null;
  async function writeLimit(): Promise<Limited> {
    try {
      const verdict = await userState.takeWriteSlot();
      if (verdict.ok) return null;
      return {
        audit: verdict.first,
        result: toolError(
          `Rate limit: at most ${RATE_LIMIT} changes per minute per person, and that limit is reached. Nothing was changed. ` +
            `Wait ${verdict.retryAfterSeconds} second(s), then try again.`,
        ),
      };
    } catch (error) {
      console.error(`write limit check failed: ${errorKind(error)}`);
      return { audit: true, result: toolError("Could not check the write limit just now. Nothing was changed. Try again in a moment.") };
    }
  }
  // Step 16: reads have a limit too (120 a minute per person), with the same fail-closed rule.
  async function readLimit(): Promise<Limited> {
    try {
      const verdict = await userState.takeReadSlot();
      if (verdict.ok) return null;
      return {
        audit: verdict.first,
        result: toolError(
          `Rate limit: at most ${READ_RATE_LIMIT} reads per minute per person, and that limit is reached. ` +
            `Wait ${verdict.retryAfterSeconds} second(s), then try again.`,
        ),
      };
    } catch (error) {
      console.error(`read limit check failed: ${errorKind(error)}`);
      return { audit: true, result: toolError("Could not check the read limit just now. Try again in a moment.") };
    }
  }
  async function noteLimited(tool: string, limited: NonNullable<Limited>): Promise<void> {
    if (limited.audit) await audited(tool, limited.result);
    else console.log(JSON.stringify({ event: "rate_limited", tool, orgId: caller.orgId, requestId: caller.requestId }));
  }
  const read = <T>(work: Parameters<typeof forTenant<T>>[2]) => forTenant(inventoryDb, caller, work, { readOnly: true });
  const write = <T>(work: Parameters<typeof forTenant<T>>[2]) => forTenant(inventoryDb, caller, work, { readOnly: false });

  // Step 16: one audit row per tool call (src/audit.ts): who, which client app, which tool, how it ended. Never the
  // arguments or the result. If the row cannot be written the call's answer still goes back (the action, if any,
  // has already happened), and the failure is logged with the request ID so the gap can be found.
  // outcome: given when the result alone cannot tell (a refusal thrown as a protocol error, for example).
  async function audited(tool: string, result: unknown, outcome: AuditOutcome = outcomeOf(result)): Promise<void> {
    try {
      await write((pg) =>
        recordAudit(pg, caller.orgId, {
          actorKind: "person",
          actor: caller.userId,
          clientId: services.clientId ?? null,
          tool,
          outcome,
          requestId: caller.requestId,
        }),
      );
    } catch (error) {
      console.error(JSON.stringify({ event: "audit_failed", tool, requestId: caller.requestId, error: errorKind(error) }));
    }
  }

  // ---------- Step 20: plans and usage ----------
  // Every tool call spends one unit of the company's monthly limit, counted in its CompanyUsage Durable Object
  // (src/billing/usage.ts), before the tool runs. get_my_plan and upgrade_plan are free, so a company at its limit can
  // still see its plan and upgrade. If the plan or the count cannot be read, the call is refused (fail closed).
  const meter = meterFor(services.billing, caller);
  const billingNow = () => services.billing.now?.() ?? new Date();
  const upgradeLink = (plan: PaidPlanId) =>
    upgradeLinkFor({ key: services.confirmationKey, baseUrl: services.baseUrl, enabled: services.billing.upgradeLinks }, caller, plan, billingNow());

  // What to say when the plan does not allow something: an upgrade link for an owner or admin (it opens Stripe's own
  // page in the browser, outside the chat), a pointer to an admin for a member, and nothing about plans or prices at
  // all on a deployment whose listing may not sell (upgradeLinks off).
  async function upgradeHint(plan: Plan): Promise<{ text: string; url: string | null }> {
    if (!services.billing.upgradeLinks) return { text: "", url: null };
    const next = upgradesFrom(plan)[0];
    if (!next) return { text: "", url: null };
    if (caller.role !== "admin") return { text: ` An owner or admin of the company can upgrade it (${PLANS[next].title} plan) with upgrade_plan.`, url: null };
    const link = await upgradeLink(next);
    if (!link) return { text: "", url: null };
    return {
      text: ` To upgrade to the ${PLANS[next].title} plan (${PLANS[next].monthlyUnits.toLocaleString("en-US")} units a month), open this link in the browser: ${link.url} (it opens Stripe's checkout page, outside the chat, and works for 30 minutes). The plan changes once Stripe confirms the payment.`,
      url: link.url,
    };
  }

  async function overLimit(charge: { plan: Plan; used: number; limit: number; resetsAt: string }, units: number, what: string) {
    const hint = await upgradeHint(charge.plan);
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            `Monthly limit reached: ${what} needs ${units} unit(s), and the company has used ${charge.used} of the ${charge.limit} units ` +
            `of its ${charge.plan.title} plan this month. Nothing was done. The count starts again on ${charge.resetsAt.slice(0, 10)}.${hint.text}`,
        },
      ],
      structuredContent: { limit_reached: true, plan: charge.plan.id, used: charge.used, limit: charge.limit, resets_at: charge.resetsAt, upgrade_url: hint.url },
    };
  }

  async function planCheck(tool: string) {
    if (FREE_TOOLS.has(tool)) return null;
    try {
      const charge = await meter.charge(1);
      return charge.ok ? null : await overLimit(charge, 1, `this call (${tool})`);
    } catch (error) {
      console.error(JSON.stringify({ event: "plan_check_failed", tool, requestId: caller.requestId, error: errorKind(error) }));
      return toolError("Could not check the company's plan just now, so nothing was done. Try again in a moment.");
    }
  }

  // How many tool calls reached the registerTool wrapper below (which audits them itself). The server is built for
  // one request, so the tools/call guard can tell whether the SDK refused a call before the wrapper ran.
  let wrappedToolCalls = 0;
  // A tool name fit for the audit log (its CHECK allows only these characters); anything else is an unknown tool.
  const auditName = (name: unknown) => (typeof name === "string" && /^[a-z0-9_]{1,64}$/.test(name) ? name : "tools/call");
  // A protocol error that says no (a bad or unknown ID, not allowed) is a refusal; anything else is an error.
  const outcomeOfThrown = (error: ProtocolError): AuditOutcome => (error.code === ProtocolErrorCode.InvalidParams || error.code === FORBIDDEN ? "refused" : "error");

  // JSON-RPC's range for errors an implementation defines: a refusal by scope, with the reason as text.
  const FORBIDDEN = -32003;
  // Installed BEFORE any tool is registered, so the tools/call handler the SDK sets goes through it: a call the SDK
  // refuses before the tool wrapper runs (arguments that fail the strict schema, an unknown tool) still gets its
  // audit row.
  function guardToolCalls() {
    const inner = server.server as unknown as { setRequestHandler: (...args: unknown[]) => unknown };
    const original = inner.setRequestHandler.bind(inner);
    inner.setRequestHandler = (...args: unknown[]) => {
      const [method] = args;
      if (method !== "tools/call" || typeof args[1] !== "function") return original(...args);
      const handler = args[1] as (request: { params?: { name?: unknown } }, ctx: ServerContext) => Promise<unknown>;
      return original("tools/call", async (request: { params?: { name?: unknown } }, ctx: ServerContext) => {
        const before = wrappedToolCalls;
        const tool = auditName(request.params?.name);
        try {
          const result = await handler(request, ctx);
          if (wrappedToolCalls === before) await audited(tool, result, (result as { isError?: boolean })?.isError ? "refused" : outcomeOf(result));
          return result;
        } catch (error) {
          if (wrappedToolCalls === before) await audited(tool, null, error instanceof ProtocolError ? outcomeOfThrown(error) : "error");
          throw error;
        }
      });
    };
  }
  guardToolCalls();

  type ToolHandler = (...args: unknown[]) => unknown;
  type ToolConfig ={ annotations?: { readOnlyHint?: boolean }; inputSchema?: unknown; scopeChallenge?: unknown };
  // The SDK's registerTool has many generic overloads; this wrapper only needs the name,
  // the annotations and the handler, so it is typed by hand (no `any`).
  const registerTool = server.registerTool.bind(server) as unknown as (name: string, config: ToolConfig, handler: ToolHandler) => unknown;
  // Every tool registration goes through here (registerAppTool calls server.registerTool too), so a tool added
  // later cannot forget any of these. In order:
  // 1. strict input: an argument the schema does not name (org_id, user_id, company...) is refused, not ignored;
  // 2. scopes: the token must carry inventory:read or inventory:write, and inventory:admin for a manager tool (src/scopes.ts),
  //    checked by the SDK before the handler runs, with a 403 insufficient_scope answer;
  // 3. the person's rate limit: 20 writes or 120 reads a minute (src/user-state.ts), failing closed;
  // 4. the tool itself; an unexpected exception becomes a plain error with the request ID, never its message;
  // 5. the audit row; and the untrusted-data notice on results that carry outsider text (src/untrusted.ts).
  (server as unknown as { registerTool: typeof registerTool }).registerTool = (name, config, handler) => {
    const readOnly = config.annotations?.readOnlyHint !== false;
    const guarded: ToolConfig = {
      ...config,
      inputSchema: config.inputSchema instanceof z.ZodObject ? config.inputSchema.strict() : config.inputSchema,
      scopeChallenge: config.scopeChallenge ?? scopeChallengeFor(name, readOnly),
    };
    const needed = scopesFor(name, readOnly);
    // Step 17: each call runs in a custom span named after the tool, and ends with one structured log line
    // (src/observability.ts): tool, company, person, request, client app, tier, duration, outcome, error kind.
    return registerTool(name, guarded, async (...args) =>
      inSpan(
        `tool ${name}`,
        { "mcp.tool.name": name, "mcp.tool.read_only": readOnly, "stockroom.org_id": caller.orgId, "stockroom.request_id": caller.requestId, "stockroom.tier": caller.tier },
        async (span) => {
          const started = Date.now();
          let outcome: ToolOutcome = "ok";
          let errorType: string | undefined;
          try {
            wrappedToolCalls++;
            const granted = services.grantedScopes;
            const missing = granted ? needed.filter((scope) => !granted.includes(scope)) : [];
            if (missing.length > 0) {
              const refused = toolError(
                `Forbidden (403): the app you are using was not given the scope ${missing.join(" and ")}, which ${name} needs. ` +
                  "Nothing was done. Disconnect and reconnect the app, and allow that access on the consent page.",
              );
              outcome = "refused";
              errorType = "insufficient_scope";
              await audited(name, refused);
              return refused;
            }
            const limited = await (readOnly ? readLimit() : writeLimit());
            if (limited) {
              outcome = "rate_limited";
              await noteLimited(name, limited);
              return limited.result;
            }
            // Step 20: the company's plan and this month's usage, decided here on the server for every tool call.
            const overPlan = await planCheck(name);
            if (overPlan) {
              outcome = "refused";
              errorType = "plan_limit";
              await audited(name, overPlan, "refused");
              return overPlan;
            }
            let result: unknown;
            try {
              result = await handler(...args);
            } catch (error) {
              outcome = error instanceof ProtocolError ? outcomeOfThrown(error) : "failed";
              errorType = errorKind(error);
              await audited(name, null, error instanceof ProtocolError ? outcomeOfThrown(error) : "error");
              if (error instanceof ProtocolError) throw error; // a protocol answer the SDK must send as it is
              return toolError(`${name} failed on the server. Nothing more is known here; quote request ${caller.requestId} when asking for help.`);
            }
            outcome = outcomeOf(result);
            if (outcome === "error") errorType = "tool_error";
            await audited(name, result);
            // Step 16: the hidden characters are removed from EVERY ordinary result (the rows tools send as JSON too), and
            // results that carry outsider text end with the untrusted-data notice (src/untrusted.ts). A form request or a
            // task handle (resultType set) is built by this server's own code and goes out as it is.
            const clean = (result as { resultType?: unknown } | undefined)?.resultType === undefined ? withoutHiddenCharacters(result) : result;
            return COMPANY_TEXT_TOOLS.has(name) ? withDataNotice(clean) : clean;
          } finally {
            span?.setAttribute("stockroom.outcome", outcome);
            if (errorType) span?.setAttribute("stockroom.error_type", errorType);
            logToolCall({
              tool: name,
              orgId: caller.orgId,
              userId: caller.userId,
              requestId: caller.requestId,
              clientId: services.clientId ?? null,
              tier: caller.tier,
              durationMs: Date.now() - started,
              outcome,
              errorType,
              environment: services.release?.environment,
              versionId: services.release?.versionId ?? undefined,
            });
          }
        },
      ),
    );
  };

  // The widgets (src/widgets.ts), served as ui:// resources. They are static HTML: every company gets the same
  // files, and the data comes from the tools.
  registerWidgets(server);

  // ---------- Stockroom Inventory: stock, suppliers and purchase orders ----------
  // The company's settings (currency and the purchase-order approval threshold), from the KV cache or Neon.
  async function companySettings(): Promise<Settings> {
    const cached = await cachedSettings(services.cache, caller);
    if (cached) return cached;
    const settings = await read((pg) => readSettings(pg, caller.orgId));
    await cacheSettings(services.cache, caller, settings);
    return settings;
  }

  // A mistake in the input is the person's to fix (a clear message); anything else is a database problem.
  function failure(tool: string, error: unknown) {
    if (error instanceof InventoryInputError) return toolError(error.message);
    return databaseError(tool, error);
  }

  const isManager = caller.role === "admin";
  const Sku = z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/, { error: "A SKU is letters, digits and dashes, such as RICE-5KG." })
    .describe("The product's SKU, such as RICE-5KG (show_stock lists them).");
  const PoNo = z
    .string()
    .trim()
    .regex(/^[Pp][Oo]-[0-9]{4,6}$/, { error: "A purchase-order number looks like PO-0012." })
    .describe("The purchase-order number, such as PO-0012.");
  const Note = z.string().trim().min(1).max(500);
  const StockRowSchema = z.object({
    sku: z.string(),
    name: z.string(),
    category: z.string(),
    unit: z.string(),
    on_hand: z.number(),
    reorder_point: z.number(),
    reorder_qty: z.number(),
    unit_cost: z.number(),
    stock_value: z.number(),
    status: z.enum(STOCK_STATUSES),
    supplier: z.string().nullable(),
  });
  const PoLineSchema = z.object({
    line_no: z.number(),
    sku: z.string(),
    name: z.string(),
    unit: z.string(),
    quantity: z.number(),
    unit_cost: z.number(),
    line_total: z.number(),
  });
  const PurchaseOrderSchema = z.object({
    po_no: z.string(),
    status: z.enum(PO_STATUSES),
    supplier: z.string(),
    supplier_email: z.string().nullable(),
    lead_time_days: z.number(),
    payment_terms: z.string(),
    note: z.string().nullable(),
    created_at: z.string(),
    created_by: z.string(),
    approved_at: z.string().nullable(),
    approved_by: z.string().nullable(),
    received_at: z.string().nullable(),
    cancelled_at: z.string().nullable(),
    expected_by: z.string().nullable(),
    lines: z.array(PoLineSchema),
    total: z.number(),
  });
  const PoCard = z.object({
    purchase_order: PurchaseOrderSchema,
    currency: z.string(),
    can_approve: z.boolean(),
    next_step: z.string(),
  });
  const MovementResultSchema = z.object({ sku: z.string(), name: z.string(), unit: z.string(), change: z.number(), on_hand: z.number() });

  function poText(po: PurchaseOrder, currency: string): string {
    const lines = po.lines.map((l) => `${l.quantity} ${l.unit} ${l.sku} (${quoted(l.name)}) at ${l.unit_cost}`).join("; ");
    return (
      `${po.po_no} to ${quoted(po.supplier)}: ${po.status}, total ${currency} ${po.total.toLocaleString("en-US")} ` +
      `(${po.lines.length} line(s): ${lines}). ${nextStepFor(po.status)}` +
      (po.expected_by && po.status === "approved" ? ` Expected by ${po.expected_by} (the supplier's lead time).` : "")
    );
  }

  async function poCard(po: PurchaseOrder) {
    const { currency } = await companySettings();
    return {
      content: [{ type: "text" as const, text: poText(po, currency) }],
      structuredContent: { purchase_order: po, currency, can_approve: isManager, next_step: nextStepFor(po.status) },
    };
  }

  registerAppTool(
    server,
    "show_stock",
    {
      title: "Show stock levels",
      description:
        "Show the company's products with stock on hand, reorder point, cost, stock value, supplier and a status (ok, low or out), " +
        "as an interactive stock table. Use it for 'what do we have', 'how many X are left', 'what is low or out of stock', or a " +
        "product's SKU. Filter by a word in the name or SKU, a category, or a status (low includes out). Low and out items come first. " +
        AMOUNTS_NOTE +
        " For headline numbers and trends use show_inventory_dashboard; to order more, open_reorder_form.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(60).optional().describe("A word from the product name or SKU."),
        category: z.string().trim().min(1).max(60).optional().describe("Only this category, such as Rice or Oil."),
        status: z.enum(STOCK_STATUSES).optional().describe("ok, low (at or below the reorder point, including out) or out."),
        limit: z.number().int().min(1).max(MAX_LIST).default(50).describe("How many products, 1 to 200."),
      }),
      outputSchema: z.object({
        currency: z.string(),
        rows: z.array(StockRowSchema),
        counts: z.object({ ok: z.number(), low: z.number(), out: z.number() }),
        truncated: z.boolean(),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    async ({ search, category, status, limit }) => {
      try {
        const rows = await read((pg) => listStock(pg, caller.orgId, { search, category, status, limit: limit + 1 }));
        const truncated = rows.length > limit;
        const shown = rows.slice(0, limit);
        const counts = { ok: 0, low: 0, out: 0 };
        for (const row of shown) counts[row.status] += 1;
        const { currency } = await companySettings();
        const summary =
          shown.length === 0
            ? "No products match."
            : `${shown.length} product(s)${truncated ? " (more match: narrow the search or raise the limit)" : ""}: ${counts.out} out of stock, ${counts.low} low, ${counts.ok} ok.`;
        return {
          content: [{ type: "text", text: `${summary} Amounts in ${currency}.\n${JSON.stringify(shown, null, 2)}` }],
          structuredContent: { currency, rows: shown, counts, truncated },
        };
      } catch (error) {
        return failure("show_stock", error);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "List the company's suppliers with their email, phone, lead time in days, payment terms, notes and how many active products " +
        "each supplies. Use it to answer questions about suppliers or terms, or to find the exact supplier name for a purchase order.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        suppliers: z.array(
          z.object({
            name: z.string(),
            email: z.string().nullable(),
            phone: z.string().nullable(),
            lead_time_days: z.number(),
            payment_terms: z.string(),
            notes: z.string().nullable(),
            products: z.number(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const suppliers = await read((pg) => listSuppliers(pg, caller.orgId));
        return {
          content: [{ type: "text", text: `${suppliers.length} supplier(s).\n${JSON.stringify(suppliers, null, 2)}` }],
          structuredContent: { suppliers },
        };
      } catch (error) {
        return failure("list_suppliers", error);
      }
    },
  );

  server.registerTool(
    "list_stock_movements",
    {
      title: "List stock movements",
      description:
        "List the latest stock movements (receipts, sales, returns, adjustments and counts), newest first, for one product or all. " +
        "Use it to explain why a stock level is what it is, or 'what came in today'.",
      inputSchema: z.object({
        sku: Sku.optional(),
        limit: z.number().int().min(1).max(MAX_LIST).default(20).describe("How many movements, 1 to 200."),
      }),
      outputSchema: z.object({
        movements: z.array(
          z.object({
            id: z.number(),
            at: z.string(),
            sku: z.string(),
            name: z.string(),
            kind: z.string(),
            quantity: z.number(),
            reference: z.string().nullable(),
            note: z.string().nullable(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ sku, limit }) => {
      try {
        const movements = await read((pg) => listMovements(pg, caller.orgId, sku, limit));
        return {
          content: [{ type: "text", text: `${movements.length} movement(s), newest first (times in Pakistan).\n${JSON.stringify(movements, null, 2)}` }],
          structuredContent: { movements },
        };
      } catch (error) {
        return failure("list_stock_movements", error);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record stock going in or out of one product: a receipt (stock in that did not come on a purchase order), a sale (stock out), " +
        "a return (a customer brought it back) or an adjustment (damage, loss or a correction; give a negative quantity to remove). " +
        "Stock can never go below zero. For goods that arrived on a purchase order use receive_purchase_order; for a shelf count use " +
        "record_stock_count. Confirm the product and quantity with the user before calling.",
      inputSchema: z.object({
        sku: Sku,
        kind: z.enum(MOVEMENT_KINDS).describe("receipt, sale, return or adjustment."),
        quantity: z
          .number()
          .int()
          .min(-1_000_000)
          .max(1_000_000)
          .refine((value) => value !== 0, { error: "The quantity must not be zero." })
          .describe("How many units. Positive, except an adjustment that removes stock, which is negative."),
        note: Note.optional().describe("Why, for the history (for example 'water damage')."),
      }),
      outputSchema: MovementResultSchema,
      annotations: ADDS_DATA,
    },
    async ({ sku, kind, quantity, note }) => {
      if (kind !== "adjustment" && quantity < 0) return toolError(`Give a positive quantity for a ${kind}; the kind already says which way the stock moves.`);
      try {
        const result = await write((pg) => recordMovement(pg, caller, { sku, kind, quantity, note }));
        return {
          content: [
            {
              type: "text",
              text: `Recorded a ${kind} of ${Math.abs(result.change)} ${result.unit} for ${result.sku} (${quoted(result.name)}). On hand now: ${result.on_hand} ${result.unit}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return failure("record_stock_movement", error);
      }
    },
  );

  server.registerTool(
    "record_stock_count",
    {
      title: "Record a shelf count",
      description:
        "Record what was physically counted on the shelf for one product. The difference from the system's number is saved as a " +
        "count movement, so the stock level matches the shelf. Use it after a stock take or when the system's number is wrong.",
      inputSchema: z.object({
        sku: Sku,
        counted: z.number().int().min(0).max(1_000_000).describe("How many units are on the shelf now."),
        note: Note.optional(),
      }),
      outputSchema: MovementResultSchema,
      annotations: ADDS_DATA,
    },
    async ({ sku, counted, note }) => {
      try {
        const result = await write((pg) => recordCount(pg, caller, sku, counted, note));
        const text =
          result.change === 0
            ? `The count matches: ${result.on_hand} ${result.unit} of ${result.sku} (${quoted(result.name)}). Nothing to correct.`
            : `Counted ${result.on_hand} ${result.unit} of ${result.sku} (${quoted(result.name)}); the system was off by ${result.change > 0 ? "+" : ""}${result.change}, now corrected.`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        return failure("record_stock_count", error);
      }
    },
  );

  server.registerTool(
    "add_product",
    {
      title: "Add a product",
      description:
        "Add a new product to the company's catalog, with its SKU, name, category, unit, unit cost, reorder point and reorder quantity, " +
        "its usual supplier (an existing supplier's name) and optionally the stock on hand now. Managers only. " +
        AMOUNTS_NOTE,
      inputSchema: z.object({
        sku: Sku,
        name: z.string().trim().min(1).max(120),
        category: z.string().trim().min(1).max(60).optional().describe("Such as Rice, Oil or Snacks. Default General."),
        unit: z.enum(UNITS).optional().describe("How it is counted. Default pcs."),
        unit_cost: z.number().min(0).max(10_000_000).describe("What one unit costs from the supplier."),
        reorder_point: z.number().int().min(0).max(1_000_000).optional().describe("Reorder when stock falls to this. Default 10."),
        reorder_qty: z.number().int().min(1).max(1_000_000).optional().describe("How many to order each time. Default 20."),
        supplier: z.string().trim().min(1).max(120).optional().describe("The usual supplier's name (list_suppliers)."),
        opening_stock: z.number().int().min(0).max(1_000_000).optional().describe("Units on hand now, if any."),
      }),
      outputSchema: z.object({ sku: z.string(), added: z.boolean() }),
      annotations: ADDS_DATA,
    },
    async (product) => {
      const refused = adminOnly(caller, "add products");
      if (refused) return refused;
      try {
        await write((pg) => addProduct(pg, caller, product));
        return {
          content: [{ type: "text", text: `Added ${product.sku.toUpperCase()} (${quoted(product.name)})${product.opening_stock ? ` with ${product.opening_stock} on hand` : ""}.` }],
          structuredContent: { sku: product.sku.toUpperCase(), added: true },
        };
      } catch (error) {
        return failure("add_product", error);
      }
    },
  );

  server.registerTool(
    "update_product",
    {
      title: "Update a product",
      description:
        "Change a product's unit cost, reorder point, reorder quantity or usual supplier, or deactivate it (active false: it disappears " +
        "from stock lists and can no longer be ordered; nothing is deleted) or reactivate it. Fields left out keep their value. Managers only.",
      inputSchema: z.object({
        sku: Sku,
        unit_cost: z.number().min(0).max(10_000_000).optional(),
        reorder_point: z.number().int().min(0).max(1_000_000).optional(),
        reorder_qty: z.number().int().min(1).max(1_000_000).optional(),
        supplier: z.string().trim().min(1).max(120).optional().describe("The new usual supplier's name."),
        active: z.boolean().optional(),
      }),
      outputSchema: z.object({ sku: z.string(), updated: z.boolean() }),
      annotations: SETS_DATA,
    },
    async ({ sku, ...change }) => {
      const refused = adminOnly(caller, "change products");
      if (refused) return refused;
      if (Object.values(change).every((value) => value === undefined)) {
        return toolError("Give at least one thing to change: unit_cost, reorder_point, reorder_qty, supplier or active.");
      }
      try {
        await write((pg) => updateProduct(pg, caller.orgId, sku, change));
        return { content: [{ type: "text", text: `Updated ${sku.toUpperCase()}.` }], structuredContent: { sku: sku.toUpperCase(), updated: true } };
      } catch (error) {
        return failure("update_product", error);
      }
    },
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add a supplier",
      description: "Add a supplier with its email, phone, lead time in days, payment terms and notes. Managers only.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(120),
        email: z.email().max(200).optional(),
        phone: z.string().trim().min(3).max(40).optional(),
        lead_time_days: z.number().int().min(0).max(180).optional().describe("Days from order to delivery. Default 7."),
        payment_terms: z.string().trim().min(1).max(200).optional().describe("Such as 'Net 30' or 'Cash on delivery'."),
        notes: z.string().trim().min(1).max(1000).optional(),
      }),
      outputSchema: z.object({ name: z.string(), added: z.boolean() }),
      annotations: ADDS_DATA,
    },
    async (supplier) => {
      const refused = adminOnly(caller, "add suppliers");
      if (refused) return refused;
      try {
        await write((pg) => addSupplier(pg, caller.orgId, supplier));
        return { content: [{ type: "text", text: `Added supplier ${quoted(supplier.name)}.` }], structuredContent: { name: supplier.name, added: true } };
      } catch (error) {
        return failure("add_supplier", error);
      }
    },
  );

  // ---------- Purchase orders ----------

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Open an interactive reorder form: the products whose stock, counting what is already on order, is at or below the reorder " +
        "point, with a suggested quantity, grouped by supplier, " +
        "and pickers for any other product. The user adjusts quantities and places the purchase order from the form. Use it when the " +
        "user wants to reorder, restock or 'order what is running low' without giving every line. " +
        AMOUNTS_NOTE,
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        approval_threshold: z.number(),
        can_approve: z.boolean(),
        suggestions: z.array(
          z.object({
            sku: z.string(),
            name: z.string(),
            unit: z.string(),
            on_hand: z.number(),
            on_order: z.number(),
            reorder_point: z.number(),
            unit_cost: z.number(),
            suggested_qty: z.number(),
            supplier: z.string().nullable(),
          }),
        ),
        products: z.array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), unit_cost: z.number(), supplier: z.string().nullable() })),
        suppliers: z.array(z.object({ name: z.string(), lead_time_days: z.number() })),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
    },
    async () => {
      try {
        const form = await read((pg) => reorderForm(pg, caller.orgId));
        const settings = await companySettings();
        const bySupplier = new Map<string, number>();
        for (const s of form.suggestions) bySupplier.set(s.supplier ?? "(no supplier)", (bySupplier.get(s.supplier ?? "(no supplier)") ?? 0) + 1);
        const summary =
          form.suggestions.length === 0
            ? "Nothing is at or below its reorder point. The form still lets the user order any product."
            : `${form.suggestions.length} product(s) to reorder: ${[...bySupplier].map(([s, n]) => `${n} from ${quoted(s)}`).join(", ")}.`;
        return {
          content: [
            {
              type: "text",
              text:
                `${summary} Orders of ${settings.currency} ${settings.po_approval_threshold.toLocaleString("en-US")} or more need a manager's approval.\n` +
                JSON.stringify(form.suggestions, null, 2),
            },
          ],
          structuredContent: { currency: settings.currency, approval_threshold: settings.po_approval_threshold, can_approve: isManager, ...form },
        };
      } catch (error) {
        return failure("open_reorder_form", error);
      }
    },
  );

  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Create a purchase order to one supplier with one or more lines (SKU and quantity; the cost is the product's current unit cost). " +
        "Below the company's approval threshold it is approved at once; at or above it, it waits for a manager (approve_purchase_order). " +
        "Shows the purchase-order card. Confirm the supplier, products and quantities with the user before calling. " +
        AMOUNTS_NOTE,
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(120).describe("The supplier's name (list_suppliers)."),
        lines: z
          .array(z.object({ sku: Sku, quantity: z.number().int().min(1).max(100_000) }).strict())
          .min(1)
          .max(MAX_PO_LINES)
          .describe("The products and quantities, one line per product."),
        note: Note.optional().describe("A note for the supplier or the team."),
      }),
      outputSchema: PoCard,
      annotations: ADDS_DATA,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ supplier, lines, note }) => {
      try {
        const settings = await companySettings();
        const po = await write((pg) => createPurchaseOrder(pg, caller, { supplier, lines, note }, settings.po_approval_threshold));
        const card = await poCard(po);
        const how =
          po.status === "approved"
            ? `Created and approved (below the ${settings.currency} ${settings.po_approval_threshold.toLocaleString("en-US")} approval threshold).`
            : `Created; it needs a manager's approval (${settings.currency} ${settings.po_approval_threshold.toLocaleString("en-US")} or more).`;
        return { ...card, content: [{ type: "text" as const, text: `${how} ${card.content[0]!.text}` }] };
      } catch (error) {
        return failure("create_purchase_order", error);
      }
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Show one purchase order as a card: supplier, status, lines, total, who made and approved it, and when it is expected. " +
        "Use it for 'show PO-0012' or 'where is my order from X' (find the number with list_purchase_orders).",
      inputSchema: z.object({ po_no: PoNo }),
      outputSchema: PoCard,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ po_no }) => {
      try {
        const po = await read((pg) => getPurchaseOrder(pg, caller.orgId, po_no));
        if (!po) return toolError(`No purchase order ${po_no.toUpperCase()} in your company. Use list_purchase_orders to see them.`);
        return await poCard(po);
      } catch (error) {
        return failure("get_purchase_order", error);
      }
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the company's purchase orders, newest first, with supplier, status, number of lines and total. Filter by status: submitted " +
        "(waiting for approval), approved (ordered, not yet received), received or cancelled. " +
        AMOUNTS_NOTE,
      inputSchema: z.object({
        status: z.enum(PO_STATUSES).optional(),
        limit: z.number().int().min(1).max(MAX_LIST).default(20),
      }),
      outputSchema: z.object({
        orders: z.array(z.object({ po_no: z.string(), status: z.enum(PO_STATUSES), supplier: z.string(), created: z.string(), lines: z.number(), total: z.number() })),
      }),
      annotations: READ_ONLY,
    },
    async ({ status, limit }) => {
      try {
        const orders = await read((pg) => listPurchaseOrders(pg, caller.orgId, status, limit));
        return {
          content: [{ type: "text", text: `${orders.length} purchase order(s)${status ? ` with status ${status}` : ""}.\n${JSON.stringify(orders, null, 2)}` }],
          structuredContent: { orders },
        };
      } catch (error) {
        return failure("list_purchase_orders", error);
      }
    },
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approve a submitted purchase order, which commits the company to pay the supplier. Managers only. The manager must type " +
        "APPROVE to confirm: the tool asks for it (a form, or a confirmation_token to pass back with what they typed). Shows the " +
        "purchase-order card.",
      inputSchema: z.object({ po_no: PoNo, ...ConfirmationFields }),
      outputSchema: PoCard,
      annotations: SETS_DATA,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async (args, ctx) => {
      const refused = adminOnly(caller, "approve purchase orders");
      if (refused) return refused;
      try {
        const po = await read((pg) => getPurchaseOrder(pg, caller.orgId, args.po_no));
        if (!po) return toolError(`No purchase order ${args.po_no.toUpperCase()} in your company. Use list_purchase_orders to see them.`);
        if (po.status !== "submitted") return toolError(`${po.po_no} cannot be approved now: its status is ${po.status}. ${nextStepFor(po.status)}`);
        const { currency } = await companySettings();
        const confirmation = await confirmed(
          "approve_purchase_order",
          args,
          ctx,
          "APPROVE",
          `This approves ${po.po_no} to ${quoted(po.supplier)} for ${currency} ${po.total.toLocaleString("en-US")}: the company commits to pay for it.`,
        );
        if (!confirmation.go) return confirmation.result;
        const approved = await write((pg) => approvePurchaseOrder(pg, caller, args.po_no));
        const card = await poCard(approved);
        return { ...card, content: [{ type: "text" as const, text: `Approved. ${card.content[0]!.text}` }] };
      } catch (error) {
        return failure("approve_purchase_order", error);
      }
    },
  );

  registerAppTool(
    server,
    "receive_purchase_order",
    {
      title: "Receive a purchase order",
      description:
        "Record that an approved purchase order was delivered in full: its status becomes received and every line is added to stock. " +
        "Calling it again for the same order changes nothing (it says the order was already received). Confirm with the user that " +
        "the delivery arrived before calling. Shows the purchase-order card.",
      inputSchema: z.object({ po_no: PoNo }),
      outputSchema: PoCard,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ po_no }) => {
      try {
        const po = await write((pg) => receivePurchaseOrder(pg, caller, po_no));
        const card = await poCard(po);
        const units = po.lines.reduce((sum, l) => sum + l.quantity, 0);
        return { ...card, content: [{ type: "text" as const, text: `Received: ${units} unit(s) added to stock. ${card.content[0]!.text}` }] };
      } catch (error) {
        return failure("receive_purchase_order", error);
      }
    },
  );

  registerAppTool(
    server,
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancel a submitted or approved purchase order that has not been received. Managers only. It cannot be undone (a new order " +
        "would be needed), so the manager must type CANCEL to confirm: the tool asks for it (a form, or a confirmation_token to pass " +
        "back with what they typed). Shows the purchase-order card.",
      inputSchema: z.object({ po_no: PoNo, ...ConfirmationFields }),
      outputSchema: PoCard,
      annotations: REMOVES_DATA,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async (args, ctx) => {
      const refused = adminOnly(caller, "cancel purchase orders");
      if (refused) return refused;
      try {
        const po = await read((pg) => getPurchaseOrder(pg, caller.orgId, args.po_no));
        if (!po) return toolError(`No purchase order ${args.po_no.toUpperCase()} in your company. Use list_purchase_orders to see them.`);
        if (po.status === "received" || po.status === "cancelled") {
          return toolError(`${po.po_no} cannot be cancelled: its status is ${po.status}. ${nextStepFor(po.status)}`);
        }
        const confirmation = await confirmed(
          "cancel_purchase_order",
          args,
          ctx,
          "CANCEL",
          `This cancels ${po.po_no} to ${quoted(po.supplier)} (${po.lines.length} line(s)). It cannot be undone.`,
        );
        if (!confirmation.go) return confirmation.result;
        const cancelled = await write((pg) => cancelPurchaseOrder(pg, caller, args.po_no));
        const card = await poCard(cancelled);
        return { ...card, content: [{ type: "text" as const, text: `Cancelled. ${card.content[0]!.text}` }] };
      } catch (error) {
        return failure("cancel_purchase_order", error);
      }
    },
  );

  // ---------- The KPI dashboard ----------

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Show the inventory dashboard: headline numbers (products, stock value, low and out of stock, open purchase orders and their " +
        "value, orders waiting for approval), units sold and received per day, the top sellers and what to reorder. Use it for " +
        "'how is the stockroom doing', 'give me an overview' or a weekly stock check. " +
        AMOUNTS_NOTE,
      inputSchema: z.object({
        days: z.number().int().min(7).max(90).default(30).describe("How many days the trend and top sellers cover, 7 to 90."),
      }),
      outputSchema: z.object({
        currency: z.string(),
        days: z.number(),
        kpis: z.object({
          products: z.number(),
          stock_value: z.number(),
          low: z.number(),
          out_of_stock: z.number(),
          open_pos: z.number(),
          open_po_value: z.number(),
          awaiting_approval: z.number(),
        }),
        daily: z.array(z.object({ day: z.string(), sold: z.number(), received: z.number() })),
        top_sellers: z.array(z.object({ sku: z.string(), name: z.string(), sold: z.number() })),
        reorder: z.array(StockRowSchema),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async ({ days }) => {
      try {
        const board = await read((pg) => dashboard(pg, caller.orgId, days));
        const { currency } = await companySettings();
        const k = board.kpis;
        const sold = board.daily.reduce((sum, d) => sum + d.sold, 0);
        const text =
          `${k.products} products worth ${currency} ${k.stock_value.toLocaleString("en-US")} at cost; ${k.out_of_stock} out of stock and ${k.low} low. ` +
          `${k.open_pos} open purchase order(s) worth ${currency} ${k.open_po_value.toLocaleString("en-US")} (${k.awaiting_approval} waiting for approval). ` +
          `${sold} unit(s) sold in the last ${days} days. Top sellers: ${board.top_sellers.map((t) => `${t.sku} (${t.sold})`).join(", ") || "none"}.`;
        return { content: [{ type: "text", text }], structuredContent: { currency, ...board } };
      } catch (error) {
        return failure("show_inventory_dashboard", error);
      }
    },
  );


  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the user's company with their name, email and role (admin or member). " +
        "Only company admins may use this; for members it returns an error saying so.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.enum(["admin", "member"]) })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      // The role comes from the member table on this request (see src/index.ts), never from the model.
      const refused = adminOnly(caller, "list members");
      if (refused) return refused;
      // Only this company's rows: the company ID comes from the verified token.
      const { results } = await db
        .prepare(
          'SELECT u."name" AS name, u."email" AS email, m."role" AS role FROM "member" m ' +
            'JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY u."name" LIMIT 200',
        )
        .bind(caller.orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = results.map((row) => ({ name: row.name, email: row.email, role: toRole(row.role) }));
      return {
        content: [{ type: "text", text: `${members.length} member(s).\n${JSON.stringify(members, null, 2)}` }],
        structuredContent: { members },
      };
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the user belongs to, with their role in each, and mark the one this connection works " +
        "for. A connection works for exactly one company, chosen when the user connected; no tool can change it. " +
        "To work in another company, the user disconnects and reconnects this app and picks that company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      const companies = await companiesFor(db, caller);
      const current = companies.find((company) => company.current);
      // Step 16: company names are typed by people (an invite can come from anyone), so they go out quoted.
      const others = companies.filter((company) => !company.current).map((company) => quoted(company.name));
      const text =
        `This connection works for ${current ? quoted(current.name) : "your current company"} (you are ${caller.role}).` +
        (others.length
          ? ` You also belong to: ${others.join(", ")}. To work in one of those, disconnect and reconnect this app and pick it on the company page.`
          : " You belong to no other company.");
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the user's company settings: the currency its costs are recorded in, and the purchase-order approval threshold " +
        "(an order total at or above it needs a manager's approval; below it, an order is approved as it is made). " +
        "updated_at is null while the company still uses the defaults (PKR, 50000).",
      inputSchema: z.object({}),
      outputSchema: Settings.extend({ cached: z.boolean() }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        let settings = await cachedSettings(services.cache, caller);
        const cached = settings !== null;
        if (!settings) {
          settings = await read((pg) => readSettings(pg, caller.orgId));
          await cacheSettings(services.cache, caller, settings);
        }
        return {
          content: [{ type: "text", text: settingsText(settings) }],
          structuredContent: { ...settings, cached },
        };
      } catch (error) {
        return databaseError("get_company_settings", error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or both of the user's company settings: currency (a three-letter ISO code such as PKR or USD; " +
        "this relabels amounts, it does not convert them) and po_approval_threshold (a purchase-order total; orders at " +
        "or above it need a manager's approval, 0 means every order does). Fields left out keep their value. Managers " +
        "only. Confirm the new values with the user before calling.",
      inputSchema: z.object({
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/, { error: "Use a three-letter currency code in capitals, such as PKR or USD." })
          .optional(),
        po_approval_threshold: z.number().min(0).max(10_000_000_000).optional().describe("A purchase-order total, 0 or more."),
      }),
      outputSchema: Settings,
      annotations: SETS_DATA,
    },
    async (change) => {
      const refused = adminOnly(caller, "change company settings");
      if (refused) return refused;
      if (Object.values(change).every((value) => value === undefined)) {
        return toolError("Give at least one setting to change: currency or po_approval_threshold.");
      }
      try {
        const settings = await write((pg) => writeSettings(pg, caller, change));
        // Neon is the truth; the cached copy is dropped so the next read refills it.
        await forgetSettings(services.cache, caller);
        return { content: [{ type: "text", text: `Saved. ${settingsText(settings)}` }], structuredContent: settings };
      } catch (error) {
        return databaseError("update_company_settings", error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone to the user's company by email, as a member (default) or an admin. It returns an invitation " +
        `link, valid for ${INVITATION_DAYS} days, for the user to send to that person: no email is sent. The person ` +
        "opens the link, signs in or creates an account with that same email, and accepts. Inviting the same email " +
        "again returns the pending invitation. Only company admins may use this.",
      inputSchema: z.object({
        email: z.email().max(200).describe("The email address of the person to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("Their role once they join."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["admin", "member"]),
        invitation_link: z.string(),
        expires_at: z.string(),
        already_invited: z.boolean(),
      }),
      annotations: SETS_DATA,
    },
    async ({ email, role }) => {
      const refused = adminOnly(caller, "invite members");
      if (refused) return refused;
      try {
        const invitation = await inviteMember(db, caller, email, role);
        const link = `${services.baseUrl}/accept-invitation?id=${encodeURIComponent(invitation.invitationId)}`;
        return {
          content: [
            {
              type: "text",
              text:
                `${invitation.alreadyExisted ? "Already invited" : "Invited"} ${invitation.email} as ${invitation.role}. ` +
                `Send them this link (valid until ${invitation.expiresAt}); they must sign in with that email to accept: ${link}`,
            },
          ],
          structuredContent: {
            email: invitation.email,
            role: invitation.role,
            invitation_link: link,
            expires_at: invitation.expiresAt,
            already_invited: invitation.alreadyExisted,
          },
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        throw error;
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the user's company by email. They lose access at once: their next request through " +
        "any app is refused. It cannot remove the user themselves or the company's last admin. Only company admins " +
        "may use this. It cannot be undone except by inviting them again, so the admin must type REMOVE to confirm: the " +
        "tool asks for it (a form, or a confirmation_token to pass back with what they typed).",
      inputSchema: z.object({
        email: z.email().max(200).describe("The email address of the member to remove."),
        ...ConfirmationFields,
      }),
      outputSchema: z.object({ email: z.string(), role: z.enum(["admin", "member"]) }),
      annotations: REMOVES_DATA,
    },
    async (args, ctx) => {
      const { email } = args;
      const refused = adminOnly(caller, "remove members");
      if (refused) return refused;
      const confirmation = await confirmed(
        "remove_member",
        args,
        ctx,
        "REMOVE",
        `This removes ${quoted(email)} from the company: they lose access at once, in every app.`,
      );
      if (!confirmation.go) return confirmation.result;
      try {
        const removed = await removeMember(db, caller, email);
        return {
          content: [{ type: "text", text: `Removed ${removed.email} (${removed.role}) from the company.` }],
          structuredContent: removed,
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        throw error;
      }
    },
  );

  // ---------- Plans and usage (step 20) ----------
  // get_my_plan shows the plan and the usage; upgrade_plan sends an owner or admin to Stripe's checkout page, OUTSIDE
  // the chat (a URL-mode elicitation, or a plain link for clients without it). Neither ever takes card details, and
  // the plan changes only when Stripe's webhook says the payment went through (src/billing/routes.ts).
  const MyPlan = z.object({
    plan: z.enum(["free", "pro", "team"]),
    title: z.string(),
    status: z.enum(["active", "past_due", "canceled"]),
    used: z.number(),
    limit: z.number(),
    percent: z.number(),
    resets_at: z.string(),
    upgrades: z.array(z.object({ plan: z.enum(["pro", "team"]), title: z.string(), monthly_units: z.number(), price_usd: z.number(), url: z.string().nullable() })),
    upgrade_note: z.string().nullable(),
  });
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show the company's plan and usage",
      description:
        "Show the company's plan (Free, Pro or Team), how many of this month's units it has used against its limit, and when " +
        "the count resets. Every tool call uses one unit; this call itself is free. Use it when the user asks about their plan, " +
        "usage, limits or billing, or after an upgrade to check that it went through. Shows a small widget.",
      inputSchema: z.object({}),
      outputSchema: MyPlan,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.myPlan.uri } },
    },
    async () => {
      let status;
      try {
        status = await meter.status();
      } catch (error) {
        return databaseError("get_my_plan", error);
      }
      const { plan, company, used, limit, resetsAt } = status;
      const offered = services.billing.upgradeLinks ? upgradesFrom(plan) : [];
      const upgrades = await Promise.all(
        offered.map(async (id) => ({
          plan: id,
          title: PLANS[id].title,
          monthly_units: PLANS[id].monthlyUnits,
          price_usd: PLANS[id].priceUsd,
          url: (await upgradeLink(id))?.url ?? null,
        })),
      );
      const upgradeNote =
        offered.length === 0 ? null : caller.role === "admin" ? "The buttons open Stripe's checkout page in your browser, outside the chat." : "Only an owner or admin can upgrade the company's plan.";
      const result = {
        plan: plan.id,
        title: plan.title,
        status: company.status,
        used,
        limit,
        percent: percent(used, limit),
        resets_at: resetsAt,
        upgrades,
        upgrade_note: upgradeNote,
      };
      const overdue = company.status === "active" ? "" : ` The ${PLANS[company.plan].title} subscription is ${company.status === "past_due" ? "overdue" : "cancelled"}, so the Free plan's limits apply.`;
      const text =
        `Plan: ${plan.title}.${overdue} Used ${used} of ${limit} units this month (${result.percent}%); the count resets on ${resetsAt.slice(0, 10)}.` +
        (upgrades.length && caller.role === "admin" ? ` To upgrade, use upgrade_plan (plans: ${upgrades.map((u) => u.plan).join(", ")}).` : "") +
        (upgrades.length && caller.role !== "admin" ? " Only an owner or admin can upgrade." : "");
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );

  const OPEN_CHECKOUT = "open_checkout"; // the key of the URL-mode input request
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the company's plan to Pro or Team. Company owners and admins only. Payment happens on Stripe's " +
        "own checkout page in the browser, OUTSIDE the chat: the tool asks the client to open that page (or returns a link " +
        "for the user to open). Never ask the user for card details in the chat. The plan changes only after Stripe confirms " +
        "the payment, usually within seconds: then call get_my_plan to check. This call is free.",
      inputSchema: z.object({ plan: z.enum(["pro", "team"]).describe("The plan to upgrade to: pro or team.") }),
      // Changes nothing by itself (the payment does, on Stripe's page), and opens a page outside this server.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ plan: wanted }, ctx) => {
      const refused = adminOnly(caller, "upgrade the company's plan");
      if (refused) return refused;
      if (!services.billing.upgradeLinks) return toolError("Plan changes are not offered through this app.");
      let status;
      try {
        status = await meter.status();
      } catch (error) {
        return databaseError("upgrade_plan", error);
      }
      if (status.company.status === "active" && PLANS[wanted].monthlyUnits <= status.plan.monthlyUnits) {
        return toolError(`The company is already on the ${status.plan.title} plan, which includes everything the ${PLANS[wanted].title} plan does. Nothing to do.`);
      }
      const link = await upgradeLink(wanted);
      if (!link) return toolError("Upgrades are not set up on this server yet, so nothing was started.");
      const message = `Pay for the ${PLANS[wanted].title} plan ($${PLANS[wanted].priceUsd} a month, ${PLANS[wanted].monthlyUnits.toLocaleString("en-US")} units) on Stripe's checkout page.`;
      const done = {
        content: [
          {
            type: "text" as const,
            text:
              "Stripe's checkout page was offered to the user. The plan is NOT changed yet: it changes only when Stripe confirms " +
              "the payment (usually within seconds of paying). Ask the user to finish paying on that page, then call get_my_plan to check.",
          },
        ],
        structuredContent: { plan: wanted, checkout_url: link.url, expires_at: link.expiresAt },
      };
      const context = ctx as ServerContext;
      if (clientCanElicitUrl(context)) {
        // The retry after the client showed the page: whatever the person chose, nothing has changed on this server.
        const answer = inputResponse(context.mcpReq.inputResponses, OPEN_CHECKOUT);
        if (answer.kind === "elicit") {
          if (answer.action === "accept") return done;
          return { content: [{ type: "text" as const, text: "The user did not open the checkout page. Nothing was changed." }], structuredContent: { plan: wanted, checkout_url: null, expires_at: null } };
        }
        return inputRequired({ inputRequests: { [OPEN_CHECKOUT]: inputRequired.elicitUrl({ message, url: link.url }) } });
      }
      // The fallback for clients without URL-mode elicitation: the same link, for the user to open themselves.
      return {
        content: [
          {
            type: "text" as const,
            text:
              `${message} Give the user this link to open in their browser (it works for 30 minutes and only for this company): ${link.url}\n` +
              "The plan is NOT changed yet: it changes only when Stripe confirms the payment. Then call get_my_plan to check. Never ask for card details in the chat.",
          },
        ],
        structuredContent: { plan: wanted, checkout_url: link.url, expires_at: link.expiresAt },
      };
    },
  );

  return server;
}

function settingsText(settings: Settings): string {
  return (
    `Currency ${settings.currency}; purchase orders of ${settings.currency} ${settings.po_approval_threshold.toLocaleString("en-US")} ` +
    "or more need a manager's approval" +
    (settings.updated_at ? ` (last changed ${settings.updated_at}).` : " (the defaults, never changed).")
  );
}
