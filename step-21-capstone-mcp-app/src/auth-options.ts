import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { INVENTORY_SCOPES } from "./scopes";

// Better Auth's settings, kept apart from the Worker so the Better Auth CLI can
// read the same plugins to generate the D1 schema (it runs in Node.js, where
// "cloudflare:workers" does not exist). src/auth.ts adds the Worker parts.

// The access-token claim that names the company the user picked when connecting.
export const ORG_CLAIM = "org_id";

export interface AuthHooks {
  // A first sign-up gets a personal company, with the new user as its admin.
  createPersonalCompany: (user: { id: string; name: string }) => Promise<void>;
  // Before the sign-in flow continues: true sends the user to the company picker.
  needsCompanyPick: (input: { userId: string; activeOrganizationId?: string | null; isContinuation: boolean }) => Promise<boolean>;
  // Before a token is issued: is the user still a member of that company?
  isMember: (userId: string, orgId: string) => Promise<boolean>;
}

export function authOptions(settings: {
  baseURL: string;
  secret: string;
  database: BetterAuthOptions["database"];
  fetchClientMetadataResource: ClientMetadataResourceFetch;
  hooks: AuthHooks;
}) {
  const { baseURL, hooks } = settings;
  return {
    baseURL,
    // Every Better Auth route lives under /api/auth; the well-known metadata stays at the root.
    basePath: "/api/auth",
    // Signs session cookies and encrypts stored secrets. Comes from a Worker secret, never the code.
    secret: settings.secret,
    database: settings.database,
    // The only browser origin allowed to call the auth API with cookies (blocks cross-site requests).
    trustedOrigins: [baseURL],
    // Email and password sign-in, chosen for this step. No email service yet, so no verification email.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // The MCP docs require this: the jwt() plugin's own /token route would hand out session JWTs.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: {
        create: {
          after: async (user: { id: string; name: string }) => hooks.createPersonalCompany(user),
        },
      },
    },
    plugins: [
      // Signs access tokens and publishes the public keys at /api/auth/jwks, so /mcp can check them.
      jwt({ disableSettingJwtHeader: true }),
      // Companies (tenants), members and roles. Whoever creates a company becomes its admin.
      organization({ creatorRole: "admin" }),
      // The OAuth 2.1 server for MCP clients. It is built on oauthProvider(), so that is not added separately.
      mcp({
        // Tokens are only valid for this server's /mcp (the token audience).
        resource: `${baseURL}/mcp`,
        // Step 16: the scopes a client may ask for. The inventory scopes (src/scopes.ts) are what the person grants a
        // client app on the consent page; the protected-resource metadata lists them as scopes_supported.
        scopes: ["openid", "profile", "email", "offline_access", ...INVENTORY_SCOPES],
        // Our own pages, served by the Worker (src/pages.ts).
        loginPage: "/sign-in",
        consentPage: "/consent",
        // After sign-in, before consent: choose which company this connection acts for.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) =>
            hooks.needsCompanyPick({
              userId: user.id,
              activeOrganizationId: session.activeOrganizationId as string | null | undefined,
              isContinuation,
            }),
          // Consent is remembered per company, and this value reaches customAccessTokenClaims.
          consentReferenceId: ({ session }) => session.activeOrganizationId as string | undefined,
        },
        // Put the chosen company in the access token, after checking the user still belongs to it.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId) throw new Error("No company was chosen for this connection.");
          if (!(await hooks.isMember(user.id, referenceId))) throw new Error("You are no longer a member of that company.");
          return { [ORG_CLAIM]: referenceId };
        },
        // Fallback for clients without Client ID Metadata Documents: Dynamic Client
        // Registration (deprecated in the 2026-07-28 spec, still allowed). Open, because
        // a client registers before anyone has signed in.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),
      // Client ID Metadata Documents: a client's ID is a URL to its own description.
      // The 2026-07-28 spec prefers this over registration.
      cimd({
        fetchClientMetadataResource: settings.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}
