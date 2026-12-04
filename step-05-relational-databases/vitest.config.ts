import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Better Auth tables, read in Node.js and applied to the test D1 database
// by test/apply-migrations.ts before the tests run.
const migrations = await readD1Migrations("./migrations");

// Tests run inside the Workers runtime (workerd), using this step's wrangler config.
// The sales tools run against a real Postgres database that test/global-setup.ts
// creates for each run and drops afterwards.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          // Test-only values, so the tests never need .dev.vars or a real secret.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // The HTTP tests never reach the sales tools; those get the per-run database instead.
          DATABASE_URL: "postgresql://not-used@invalid.example/none",
        },
      },
    }),
  ],
  test: {
    // pg is CommonJS; Vite turns it into an ES module for the Workers runtime in tests
    // (Wrangler's own bundler does the same for deploys).
    // Node's built-in modules (net, tls, events...) stay imports: the Workers runtime provides them.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          rolldownOptions: { platform: "node", external: [...builtinModules, /^node:/] },
        },
      },
    },
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Each sales tool call opens a real connection to Neon.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
