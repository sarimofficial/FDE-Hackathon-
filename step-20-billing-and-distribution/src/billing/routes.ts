// Step 20: the two billing addresses of the Worker (src/index.ts routes them here):
//   POST /stripe/webhook     Stripe tells the server that a payment succeeded or a subscription changed
//   GET  /billing/checkout   an upgrade link from a tool: creates the Checkout session and sends the browser to Stripe
// Neither takes a company from the request. The webhook finds it from this server's own records of the Stripe IDs;
// the checkout link carries a sealed ticket minted for the signed-in admin (src/billing/checkout-link.ts).
import { currentRole } from "../identity";
import { companyForStripe, forTenant } from "../tenant";
import { errorKind } from "../safe-log";
import { verifyCheckoutTicket } from "./checkout-link";
import type { CompanyUsage } from "./usage";
import { companyUsageFor } from "./usage";
import { actionFor, createCheckoutSession, type StripeFetch, type StripePrices, StripeEvent, verifyStripeSignature } from "./stripe";
import { applyBillingEvent, checkoutPlan, completeCheckout, type EventOutcome, type PlanChange, recordCheckout } from "./store";

export const MAX_WEBHOOK_BYTES = 256 * 1024;

export interface WebhookDeps {
  webhookSecret: string | undefined; // whsec_..., a Wrangler secret
  prices: StripePrices;
  billingDb: string | null; // the shared database (src/billing/store.ts billingDatabase)
  usage: DurableObjectNamespace<CompanyUsage>;
  nowSeconds?: () => number;
}

export type WebhookResult = { status: number; outcome: EventOutcome | "rejected" | "unknown_company" | "error"; orgId?: string };

const reply = (result: WebhookResult) =>
  Response.json({ received: result.status < 300, outcome: result.outcome }, { status: result.status });

export async function handleStripeWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  return reply(await processStripeWebhook(request, deps));
}

// The webhook, returning what it did, so tests can check the outcome as well as the status code.
export async function processStripeWebhook(request: Request, deps: WebhookDeps): Promise<WebhookResult> {
  const now = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  if (request.method !== "POST") return { status: 405, outcome: "rejected" };
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_WEBHOOK_BYTES) return { status: 413, outcome: "rejected" };
  const raw = await request.text();
  if (raw.length > MAX_WEBHOOK_BYTES) return { status: 413, outcome: "rejected" };
  // 1. The signature, over the raw body, before anything in it is believed.
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature"), deps.webhookSecret ?? "", now))) {
    return { status: 400, outcome: "rejected" };
  }
  let event: StripeEvent;
  try {
    const parsed = StripeEvent.safeParse(JSON.parse(raw));
    if (!parsed.success) return { status: 400, outcome: "rejected" };
    event = parsed.data;
  } catch {
    return { status: 400, outcome: "rejected" };
  }
  const action = actionFor(event, deps.prices);
  // Answered 200 so Stripe does not send it again: there is nothing to do with it.
  if (action.kind === "ignore") return { status: 200, outcome: "ignored" };
  if (!deps.billingDb) return { status: 503, outcome: "error" };

  try {
    // 2. Which company: only from this server's own record of the session or subscription.
    const orgId =
      action.kind === "checkout"
        ? await companyForStripe(deps.billingDb, "checkout", action.sessionId)
        : await companyForStripe(deps.billingDb, "subscription", action.subscriptionId);
    if (!orgId) {
      // Not ours (another environment's session, or a subscription this server never recorded). Logged, and
      // answered 200 so Stripe stops sending it.
      console.log(JSON.stringify({ event: "stripe_webhook", type: event.type, eventId: event.id, outcome: "unknown_company" }));
      return { status: 200, outcome: "unknown_company" };
    }
    // 3. As that company, through the one tenant helper: row-level security applies from here on.
    const outcome = await forTenant(
      deps.billingDb,
      { orgId },
      async (pg) => {
        let change: PlanChange | null = null;
        if (action.kind === "checkout") {
          // The plan this company's own record says the session was for, never the session's metadata.
          const plan = await checkoutPlan(pg, orgId, action.sessionId);
          if (plan) change = { plan, status: "active", customerId: action.customerId, subscriptionId: action.subscriptionId };
        } else {
          // A cancellation (or an unpaid subscription) drops to the free plan; an update keeps the plan of its price.
          const plan = action.status === "canceled" ? "free" : action.plan;
          if (plan) change = { plan, status: action.status, customerId: null, subscriptionId: action.subscriptionId };
        }
        const applied = await applyBillingEvent(pg, orgId, { id: event.id, type: event.type, created: event.created }, change);
        if (applied === "applied" && action.kind === "checkout") await completeCheckout(pg, orgId, action.sessionId);
        return applied;
      },
      { readOnly: false },
    );
    // 4. The plan changed in Neon: the company's usage object forgets its copy, so the next call reads the new plan.
    if (outcome === "applied") await companyUsageFor(deps.usage, { orgId }).forgetPlan();
    console.log(JSON.stringify({ event: "stripe_webhook", type: event.type, eventId: event.id, orgId, outcome }));
    return { status: 200, outcome, orgId };
  } catch (error) {
    // A database that cannot be reached: 500, so Stripe tries again later (it retries for up to three days).
    console.error(JSON.stringify({ event: "stripe_webhook", type: event.type, eventId: event.id, outcome: "error", error: errorKind(error) }));
    return { status: 500, outcome: "error" };
  }
}

// ---------- the upgrade link ----------

export interface CheckoutDeps {
  db: D1Database; // Better Auth's tables: the person's role, read now
  key: string | undefined; // the confirmation key (a Worker secret, passed in by src/index.ts): the seal of the ticket
  secretKey: string | undefined; // STRIPE_SECRET_KEY, sk_test_...
  prices: StripePrices;
  baseUrl: string;
  billingDb: string | null;
  upgradeLinks: boolean; // false for a directory listing that may not sell (DISTRIBUTION.md, ChatGPT)
  fetcher?: StripeFetch;
  nowSeconds?: () => number;
}

export type CheckoutResult = { kind: "redirect"; url: string; sessionId: string } | { kind: "refused"; status: number; message: string };

export async function startCheckout(token: string | null, deps: CheckoutDeps): Promise<CheckoutResult> {
  const now = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  if (!deps.upgradeLinks) return { kind: "refused", status: 404, message: "Upgrades are not offered through this app." };
  if (!token || !deps.key) return { kind: "refused", status: 400, message: "This upgrade link is not valid. Ask for a new one in the chat." };
  const checked = await verifyCheckoutTicket(deps.key, token, now);
  if (!checked.ok) {
    return checked.reason === "expired"
      ? { kind: "refused", status: 410, message: "This upgrade link has expired (links last 30 minutes). Ask for a new one in the chat." }
      : { kind: "refused", status: 400, message: "This upgrade link is not valid. Ask for a new one in the chat." };
  }
  const { org: orgId, user: userId, plan } = checked.ticket;
  // The role NOW, not when the link was made: only an owner or admin may pay for the company.
  if ((await currentRole(deps.db, userId, orgId)) !== "admin") {
    return { kind: "refused", status: 403, message: "Only an owner or admin of the company can upgrade its plan." };
  }
  if (!deps.secretKey || !deps.billingDb) return { kind: "refused", status: 503, message: "Payments are not set up on this server yet." };
  const price = plan === "pro" ? deps.prices.pro : deps.prices.team;
  // A double click on the same link gets the same session: the key is the link plus the current minute. Not the link
  // alone: Stripe keeps the answer for a key for a day, ERRORS included, so a link that failed once (for example
  // before the Stripe account had a name) would get the same error back on every retry for the rest of its life.
  const minute = Math.floor((deps.nowSeconds?.() ?? Date.now() / 1000) / 60);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${token}:${minute}`)));
  const idempotencyKey = `checkout-${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const session = await createCheckoutSession(
    {
      secretKey: deps.secretKey,
      price,
      successUrl: `${deps.baseUrl}/billing/done`,
      cancelUrl: `${deps.baseUrl}/billing/cancelled`,
      reference: orgId,
      idempotencyKey,
    },
    deps.fetcher,
  );
  // Recorded against the company BEFORE the browser goes to Stripe, so the webhook always finds it.
  await forTenant(deps.billingDb, { orgId }, (pg) => recordCheckout(pg, orgId, session.id, plan, userId), { readOnly: false });
  return { kind: "redirect", url: session.url, sessionId: session.id };
}
