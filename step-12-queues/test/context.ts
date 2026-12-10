import { testEmbedder } from "../src/embeddings";
import { env } from "cloudflare:workers";
// A tenant context for tests that call createServer directly. In production
// src/index.ts builds it with resolveTenant after verifying the token; here the test
// plays that part. Shared tier unless a test says otherwise.
import type { Role } from "../src/identity";
import type { ImportMessage } from "../src/imports/message";
import type { TenantContext } from "../src/tenancy/context";

export function contextFor(person: { userId: string; orgId: string; role: Role }, extra: Partial<TenantContext> = {}): TenantContext {
  return { tier: "shared", databaseBinding: null, requestId: crypto.randomUUID(), ...person, ...extra };
}

// A stand-in for the order-imports queue (step 12). It keeps what bulk_import_orders sends, so a
// test can read the messages and hand them to the consumer itself, in the order and the number of
// times it chooses (a real queue would deliver them on its own schedule). Give it an error to
// make every send fail, as an unreachable queue would.
export function recordingQueue(failWith?: Error) {
  const sent: ImportMessage[] = [];
  const queue = {
    async send(body: ImportMessage) {
      if (failWith) throw failWith;
      sent.push(body);
    },
    async sendBatch(messages: Iterable<{ body: ImportMessage }>) {
      if (failWith) throw failWith;
      for (const message of messages) sent.push(message.body);
    },
  } as unknown as Queue<ImportMessage>;
  return { queue, sent };
}

// What src/index.ts passes to createServer: the settings cache (the test KV from
// wrangler.jsonc, fresh for each test file), the address for invitation links, and a
// recording queue for the imports.
export function testServices(importQueue: Queue<ImportMessage> = recordingQueue().queue) {
  return { cache: env.CACHE, baseUrl: "http://localhost:8787", embedder: testEmbedder, userStates: env.USER_STATE, importQueue };
}
