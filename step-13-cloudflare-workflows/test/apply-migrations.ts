import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// Creates the Better Auth tables in the test D1 database (skips any already applied).
await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS);
