// Only for the Better Auth CLI, which runs in Node.js and generates the D1 schema:
//   npx auth generate --config auth.config.ts --output migrations/0001_better_auth.sql
// It uses the same plugins as the Worker (src/auth-options.ts) on an empty
// in-memory SQLite database, so the generated SQL creates every table D1 needs.
// Nothing here runs in the Worker.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./src/auth-options";

const unused = async () => {
  throw new Error("Not used by the CLI.");
};

export const auth = betterAuth(
  authOptions({
    baseURL: "http://localhost:8787",
    secret: "cli-only-not-a-real-secret-0123456789",
    database: new DatabaseSync(":memory:"),
    fetchClientMetadataResource: unused,
    hooks: { createPersonalCompany: unused, needsCompanyPick: unused, isMember: unused },
  }),
);
