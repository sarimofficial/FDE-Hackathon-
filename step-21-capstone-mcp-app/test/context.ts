// What the tests use to stand in for src/index.ts: a tenant context for a verified caller, the services createServer
// gets, the plan check, and a helper for the tools that ask the person to type a word first.
import { env } from "cloudflare:workers";
import type { Role } from "../src/identity";
import type { TenantContext } from "../src/tenancy/context";
import type { BillingServices } from "../src/billing/meter";
import type { CompanyPlan } from "../src/billing/plans";

// A tenant context for tests that call createServer directly. In production src/index.ts builds it with
// resolveTenant after verifying the token; here the test plays that part. Shared tier unless a test says otherwise.
export function contextFor(person: { userId: string; orgId: string; role: Role }, extra: Partial<TenantContext> = {}): TenantContext {
  return { tier: "shared", databaseBinding: null, requestId: crypto.randomUUID(), ...person, ...extra };
}

// Approving or cancelling a purchase order and removing a member ask the person to type a word first
// (src/confirm.ts). Tests that are about what the tool DOES, not about the confirmation, call it through this: the
// first call is asked, and the second carries the token and the word, as a client without elicitation does once the
// person has typed it. A first call that is not a confirmation question (an error, a refusal) is returned as it is.
type MaybeConfirm = { isError?: boolean; structuredContent?: Record<string, unknown> };
export async function confirmedCall<T extends MaybeConfirm>(call: (args: Record<string, unknown>) => Promise<T>, args: Record<string, unknown>): Promise<T> {
  const first = await call(args);
  const asked = first.structuredContent;
  if (!first.isError || asked?.confirmation !== "needed") return first;
  return call({ ...args, confirmation_token: asked.confirmation_token, confirm: asked.confirm_word });
}

// What src/index.ts passes to createServer: the settings cache (the test KV from wrangler.jsonc, fresh for each test
// file), the address for invitation links, the UserState objects (rate limits, spent confirmations), the test
// confirmation key (vitest.config.ts), a made-up client app for the audit log and the plan check.
export function testServices(billing: BillingServices = testBilling()) {
  return {
    cache: env.CACHE,
    baseUrl: "http://localhost:8787",
    userStates: env.USER_STATE,
    confirmationKey: env.CONFIRMATION_KEY,
    clientId: "test-client",
    billing,
  };
}

// The plan check for tests that are not about billing. Every company is on the Team plan here, so its limit never
// gets in their way, and the usage objects are the test ones (fresh for each test file). test/billing.test.ts passes
// its own: plans read from the test database, and a clock it controls.
export function testBilling(overrides: Partial<BillingServices> = {}): BillingServices {
  const team: CompanyPlan = { plan: "team", status: "active" };
  return { usage: env.COMPANY_USAGE, upgradeLinks: true, planFor: async () => team, ...overrides };
}
