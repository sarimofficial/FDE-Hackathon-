import { testEmbedder } from "../src/embeddings";
import { env } from "cloudflare:workers";
// A tenant context for tests that call createServer directly. In production
// src/index.ts builds it with resolveTenant after verifying the token; here the test
// plays that part. Shared tier unless a test says otherwise.
import type { Role } from "../src/identity";
import type { TenantContext } from "../src/tenancy/context";

export function contextFor(person: { userId: string; orgId: string; role: Role }, extra: Partial<TenantContext> = {}): TenantContext {
  return { tier: "shared", databaseBinding: null, requestId: crypto.randomUUID(), ...person, ...extra };
}

// What src/index.ts passes to createServer: the settings cache (the test KV from
// wrangler.jsonc, fresh for each test file) and the address for invitation links.
export function testServices() {
  return { cache: env.CACHE, baseUrl: "http://localhost:8787", embedder: testEmbedder, userStates: env.USER_STATE };
}
