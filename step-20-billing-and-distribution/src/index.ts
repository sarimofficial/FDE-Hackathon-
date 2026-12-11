import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { type Auth, createAuth } from "./auth";
import { ORG_CLAIM } from "./auth-options";
import { renderPage, statusPage } from "./pages";
import { billingDatabase, readPlan } from "./billing/store";
import { handleStripeWebhook, startCheckout } from "./billing/routes";
import type { BillingServices } from "./billing/meter";
import { StripeApiError, type StripePrices } from "./billing/stripe";
import { createServer } from "./server";
import { embedderFor } from "./embeddings";
import { handleQueue } from "./imports/consumer";
import { handleEventsQueue } from "./events/consumer";
import { isEventsQueue, sweepUnpublished } from "./events/publish";
import { productionWebhookDeps } from "./events/webhook";
import { resolveTenant, type TenantContext } from "./tenancy/context";
import { salesDatabaseFor } from "./tenancy/router";
import { SALES_SCOPES, SCOPES } from "./scopes";
import { checkAccessTokenClaims } from "./token-claims";
import { inSpan } from "./observability";
import { errorKind } from "./safe-log";
import { applyFreeMonthlyUnits } from "./billing/plans";

// The optional demo setting that lowers the Free plan's monthly limit (see plans.ts). Read once at load: it is
// configuration, the same for every request and every company, not request data.
applyFreeMonthlyUnits(env.FREE_MONTHLY_UNITS);

// Better Auth is created on the first request, not when the Worker starts:
// it reads D1 while starting, and Workers allow I/O only inside a request.
// It is then reused by later requests on this copy of the Worker. It holds no
// request data: users, sessions and companies live in D1 (DB), sales in Neon (via HYPERDRIVE).
let auth: Auth | undefined;
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

// The Durable Object class must be exported from the Worker's main module (step 11).
export { UserState } from "./user-state";
// So must the Workflow class (step 13): the "workflows" entry in wrangler.jsonc names it, and the
// engine runs it inside this same Worker.
export { GenerateSalesReport } from "./reports/workflow";
// And step 15's per-company Durable Object, which holds the company's event subscriptions.
export { CompanyEvents } from "./events/company-events";
// Step 20: the per-company usage counter (src/billing/usage.ts).
export { CompanyUsage } from "./billing/usage";

// Step 20: Stripe's two price IDs (not secrets: wrangler.jsonc vars) and whether this deployment may show upgrade
// links at all ("off" for a deployment listed in ChatGPT's directory, which may not sell; DISTRIBUTION.md).
function stripePrices(): StripePrices {
  return { pro: env.STRIPE_PRICE_PRO ?? "", team: env.STRIPE_PRICE_TEAM ?? "" };
}
const upgradeLinksOn = () => String(env.UPGRADE_LINKS) !== "off";

function billingServices(): BillingServices {
  const database = billingDatabase(env);
  return {
    usage: env.COMPANY_USAGE,
    upgradeLinks: upgradeLinksOn(),
    planFor: async (caller) => {
      if (!database) throw new Error("no billing database");
      return readPlan(database, caller);
    },
  };
}

function getAuth(): Auth {
  auth ??= createAuth(env);
  return auth;
}

// The MCP handler builds a fresh McpServer for every request. The verified
// caller arrives in authInfo (set below, after the token check), never from
// the request body, so a tool cannot be tricked into acting for someone else.
// The caller's sales database was chosen by the tenant router before this runs.
const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const { caller, salesDb } = verifiedFrom(authInfo);
    return createServer(env.DB, salesDb, caller, {
      cache: env.CACHE,
      baseUrl: env.BETTER_AUTH_URL,
      embedder: embedderFor(env),
      userStates: env.USER_STATE,
      importQueue: env.ORDER_IMPORTS,
      salesReports: env.SALES_REPORT,
      eventsQueue: env.EVENTS,
      companyEvents: env.COMPANY_EVENTS,
      // Step 16: the key that seals confirmations (a Wrangler secret), and the client app for the audit log.
      confirmationKey: env.CONFIRMATION_KEY,
      clientId: authInfo?.clientId ?? null,
      grantedScopes: authInfo?.scopes ?? [],
      // Step 18: the environment and the Worker version, for the tool_call log line.
      release: { environment: env.ENVIRONMENT, versionId: env.CF_VERSION_METADATA?.id ?? null },
      // Step 20: plans and usage.
      billing: billingServices(),
    });
  },
  { route: "/mcp" },
);

function verifiedFrom(authInfo: AuthInfo | undefined): { caller: TenantContext; salesDb: string } {
  const caller = authInfo?.extra?.caller as TenantContext | undefined;
  const salesDb = authInfo?.extra?.salesDb;
  // Unreachable: /mcp only reaches the handler through the token check and the router.
  if (!caller || typeof salesDb !== "string") throw new Error("No verified caller for this MCP request.");
  return { caller, salesDb };
}

// /mcp requires a valid access token. requireMcpAuth checks its signature
// (against the keys at /api/auth/jwks), issuer, expiry and audience (this /mcp),
// and answers 401 with the WWW-Authenticate discovery header when it is missing.
// Step 16: it also needs sales:read at least (403 insufficient_scope otherwise), and a 401
// asks the client for all three sales scopes, so the consent screen shows them. Each tool
// then needs its own scopes (src/scopes.ts), checked by the MCP SDK before it runs.
// The 401 also asks for offline_access: Better Auth issues a refresh token only for it, and a
// client that copies the challenge's scopes would otherwise have to sign in again every hour.
function getProtectedMcp(): (request: Request) => Promise<Response> {
  protectedMcp ??= requireMcpAuth(getAuth(), verifiedMcpRequest, {
    resource: mcpResource(),
    requiredScopes: [SCOPES.read],
    challengeScopes: [...SALES_SCOPES, "offline_access"],
  });
  return protectedMcp;
}

function mcpResource(): string {
  return `${env.BETTER_AUTH_URL}/mcp`;
}

// Runs only after requireMcpAuth has verified the token. claims are its contents.
async function verifiedMcpRequest(request: Request, claims: Record<string, unknown>): Promise<Response> {
  // Step 16: our own, visible check of the claims (src/token-claims.ts), against the same issuer
  // requireMcpAuth used: this server's Better Auth. Only this server's /mcp may be the audience, so a
  // token minted for another service is refused here, and no token is ever passed on to another one.
  const checked = checkAccessTokenClaims(claims, {
    issuer: (await getAuth().$context).baseURL,
    audience: mcpResource(),
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  if (!checked.ok) return unauthorized(checked.reason);
  // One tenant context for the whole request: the company and person from the token,
  // the role and tier read from D1 now, so removing or demoting someone applies on
  // their next call (src/tenancy/context.ts).
  const resolved = await resolveTenant(env.DB, claims, ORG_CLAIM);
  if (!resolved.ok) return forbidden(resolved.message);
  const caller = resolved.context;
  // The tenant router: the shared database or the company's own. It fails closed.
  const route = salesDatabaseFor(env, caller);
  if (!route.ok) return unavailable(route.message);
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  const authInfo: AuthInfo = {
    token: bearerToken(request),
    clientId: typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "unknown",
    scopes: scope.split(" ").filter(Boolean),
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    extra: { caller, salesDb: route.connectionString },
  };
  return mcpHandler.fetch(request, { authInfo });
}

function bearerToken(request: Request): string {
  return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
}

// The same 401 shape requireMcpAuth sends, with the discovery header, so the client signs in again.
function unauthorized(reason: string): Response {
  const metadata = `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource/mcp`;
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: `Unauthorized: ${reason}. Sign in again.` } },
    { status: 401, headers: { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${metadata}"` } },
  );
}

function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status: 403 });
}

function unavailable(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32002, message } }, { status: 503 });
}

export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") return getProtectedMcp()(request);
    // Better Auth: its API, and the discovery documents clients read after a 401
    // (protected-resource metadata, authorization-server metadata, OpenID configuration).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return getAuth().handler(request);
    // Step 20: Stripe's webhook (signature checked over the raw body) and the upgrade links' checkout redirect.
    if (pathname === "/stripe/webhook") {
      return handleStripeWebhook(request, {
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        prices: stripePrices(),
        billingDb: billingDatabase(env),
        usage: env.COMPANY_USAGE,
      });
    }
    if (pathname === "/billing/checkout" && request.method === "GET") {
      try {
        const started = await startCheckout(new URL(request.url).searchParams.get("t"), {
          db: env.DB,
          key: env.CONFIRMATION_KEY,
          secretKey: env.STRIPE_SECRET_KEY,
          prices: stripePrices(),
          baseUrl: env.BETTER_AUTH_URL,
          billingDb: billingDatabase(env),
          upgradeLinks: upgradeLinksOn(),
        });
        if (started.kind === "redirect") return Response.redirect(started.url, 303);
        return statusPage("Upgrade not started", started.message, started.status);
      } catch (error) {
        const stripeSaid = error instanceof StripeApiError ? error.message : undefined;
        console.error(JSON.stringify({ event: "checkout_failed", error: errorKind(error), stripe: stripeSaid }));
        return statusPage("Upgrade not started", "Stripe's checkout could not be opened just now. Nothing was charged. Try the link again in a minute.", 502);
      }
    }
    // The sign-in, company and consent pages (and step 20's billing, privacy and terms pages).
    const page = renderPage(pathname);
    if (page) return page;
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },

  // Step 12: the same Worker that serves /mcp consumes the order-imports queue and its dead-letter
  // queue, in batches, in the background (src/imports/consumer.ts). There is no request and no
  // token here, so the consumer takes the company and person from each message's tenant envelope
  // and re-checks them before it writes.
  //
  // Step 15: it also consumes the events queue, delivering each event to its company's webhook subscribers
  // (src/events/consumer.ts).
  //
  // Step 17: each batch runs in a custom span, and ends with one structured log line (queue, size, duration, outcome).
  async queue(batch, workerEnv): Promise<void> {
    const started = Date.now();
    let outcome = "ok";
    try {
      await inSpan("queue.consume", { "messaging.system": "cloudflare_queues", "messaging.destination.name": batch.queue, "messaging.batch.message_count": batch.messages.length }, async () => {
        if (isEventsQueue(batch.queue)) {
          await handleEventsQueue(batch, { db: workerEnv.DB, bindings: workerEnv, companyEvents: workerEnv.COMPANY_EVENTS, webhook: productionWebhookDeps });
          return;
        }
        await handleQueue(batch, { db: workerEnv.DB, bindings: workerEnv });
      });
    } catch (error) {
      outcome = errorKind(error);
      throw error;
    } finally {
      console.log(JSON.stringify({ event: "queue_batch", queue: batch.queue, messages: batch.messages.length, durationMs: Date.now() - started, outcome }));
    }
  },

  // Step 15: the cron trigger in wrangler.jsonc. It sends again any event that was committed to the outbox but
  // never reached the queue (src/events/publish.ts). It runs with no person behind it, as "outbox-sweep".
  async scheduled(_controller, workerEnv, ctx): Promise<void> {
    ctx.waitUntil(sweepUnpublished({ db: workerEnv.DB, bindings: workerEnv, queue: workerEnv.EVENTS }).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;
