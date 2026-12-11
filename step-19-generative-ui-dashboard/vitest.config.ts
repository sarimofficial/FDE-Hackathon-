import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Better Auth tables, read in Node.js and applied to the test D1 database
// by test/apply-migrations.ts before the tests run.
const migrations = await readD1Migrations("./migrations");

// The HYPERDRIVE binding needs a local address before the Workers runtime starts.
// The tests never use it (the sales tests get the per-run database from
// test/global-setup.ts), so it points nowhere, and .env.dev's real one is not read.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgresql://not-used:not-used@invalid.example:5432/none";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
  "postgresql://not-used:not-used@invalid.example:5432/enterprise";

// Tests run inside the Workers runtime (workerd), using this step's wrangler config.
// The sales tools run against a real Postgres database that test/global-setup.ts
// creates for each run and drops afterwards.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // No remote bindings: the AI binding has no local simulator, so with this off
      // the tests never reach Cloudflare and need no login. They embed with the
      // deterministic test embedder instead (EMBEDDINGS below, src/embeddings.ts).
      remoteBindings: false,
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          EMBEDDINGS: "test",
          // Test-only values, so the tests never need .dev.vars or a real secret.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          CONFIRMATION_KEY: "test-only-confirmation-key-not-used-anywhere-else-0123456789",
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
    // One test file at a time: test/data-matrix.test.ts plants bugs in the shared
    // per-run database (and removes them), which must never overlap other tests.
    fileParallelism: false,
    setupFiles: ["./test/apply-migrations.ts"],
    // Each sales tool call opens a real connection to Neon.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
