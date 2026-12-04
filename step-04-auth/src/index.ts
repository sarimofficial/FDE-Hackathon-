import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { type Auth, createAuth } from "./auth";
import { ORG_CLAIM } from "./auth-options";
import { type Caller, currentRole } from "./identity";
import { renderPage } from "./pages";
import { createServer } from "./server";

// Better Auth is created on the first request, not when the Worker starts:
// it reads D1 while starting, and Workers allow I/O only inside a request.
// It is then reused by later requests on this copy of the Worker. It holds no
// request data: users, sessions and companies live in D1 (DB), notes in KV (NOTES).
let auth: Auth | undefined;
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;

function getAuth(): Auth {
  auth ??= createAuth(env);
  return auth;
}

// The MCP handler builds a fresh McpServer for every request. The verified
// caller arrives in authInfo (set below, after the token check), never from
// the request body, so a tool cannot be tricked into acting for someone else.
const mcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(env.NOTES, env.DB, callerFrom(authInfo), notesChanged),
  { route: "/mcp" },
);

function callerFrom(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller as Caller | undefined;
  // Unreachable: /mcp only reaches the handler through the token check.
  if (!caller) throw new Error("No verified caller for this MCP request.");
  return caller;
}

// Sends notifications/resources/list_changed after a note is created or deleted,
// to clients listening on this same copy of the Worker (see the step 03 notes).
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

// /mcp requires a valid access token. requireMcpAuth checks its signature
// (against the keys at /api/auth/jwks), issuer, expiry and audience (this /mcp),
// and answers 401 with the WWW-Authenticate discovery header when it is missing.
function getProtectedMcp(): (request: Request) => Promise<Response> {
  protectedMcp ??= requireMcpAuth(getAuth(), verifiedMcpRequest, { resource: `${env.BETTER_AUTH_URL}/mcp` });
  return protectedMcp;
}

// Runs only after requireMcpAuth has verified the token. claims are its contents.
async function verifiedMcpRequest(request: Request, claims: Record<string, unknown>): Promise<Response> {
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : undefined;
  if (!userId || !orgId) return forbidden("This token does not name a user and a company. Reconnect to sign in again.");
  // The role is looked up now, on every request, so removing or demoting someone applies on their next call.
  const role = await currentRole(env.DB, userId, orgId);
  if (!role) return forbidden("You are not a member of this company any more. Reconnect and pick another company.");
  const caller: Caller = { userId, orgId, role };
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  const authInfo: AuthInfo = {
    token: bearerToken(request),
    clientId: typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "unknown",
    scopes: scope.split(" ").filter(Boolean),
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    extra: { caller },
  };
  return mcpHandler.fetch(request, { authInfo });
}

function bearerToken(request: Request): string {
  return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
}

function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status: 403 });
}

export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") return getProtectedMcp()(request);
    // Better Auth: its API, and the discovery documents clients read after a 401
    // (protected-resource metadata, authorization-server metadata, OpenID configuration).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return getAuth().handler(request);
    // The sign-in, company and consent pages.
    const page = renderPage(pathname);
    if (page) return page;
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
