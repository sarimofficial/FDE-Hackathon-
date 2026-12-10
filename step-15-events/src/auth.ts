import { betterAuth } from "better-auth";
import { authOptions } from "./auth-options";
import { createMetadataFetch } from "./cimd-fetch";
import { companiesOf, currentRole } from "./identity";

// The Better Auth instance for this Worker: users, sessions, companies and the
// OAuth server live in the D1 database bound as DB.
export function createAuth(env: { DB: D1Database; BETTER_AUTH_URL: string; BETTER_AUTH_SECRET: string }) {
  const auth = betterAuth(
    authOptions({
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
      database: env.DB,
      fetchClientMetadataResource: createMetadataFetch(),
      hooks: {
        createPersonalCompany: async (user): Promise<void> => {
          // The slug must be unique, so it is built from the user ID.
          await auth.api.createOrganization({
            body: { name: `${user.name}'s company`, slug: `personal-${user.id.toLowerCase()}`, userId: user.id },
          });
        },
        needsCompanyPick: async ({ userId, activeOrganizationId, isContinuation }): Promise<boolean> => {
          // Read from D1 by user ID, not through the session: on the sign-in request
          // itself the browser does not have the new session cookie yet.
          const companies = await companiesOf(env.DB, userId);
          // No valid company chosen yet: always ask.
          if (!companies.includes(activeOrganizationId ?? "")) return true;
          // Already chosen, but the user belongs to several: ask once per connection.
          return !isContinuation && companies.length > 1;
        },
        isMember: async (userId, orgId): Promise<boolean> => (await currentRole(env.DB, userId, orgId)) !== null,
      },
    }),
  );
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
