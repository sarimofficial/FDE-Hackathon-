// Step 20: the little of Stripe this server needs, over plain fetch (no SDK): verify a webhook's signature, read the
// three event types that change a plan, and create a Checkout session. Stripe runs in TEST MODE only: the keys are
// sk_test_... and whsec_..., stored as Wrangler secrets and passed in by src/index.ts.
import { z } from "zod";
import type { PaidPlanId, PlanStatus } from "./plans";

// ---------- webhook signatures ----------

export const SIGNATURE_TOLERANCE_SECONDS = 300; // Stripe's own default: a signature older than 5 minutes is refused

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

// Compares two hex strings in constant time, so the check does not leak how much of a forged signature was right.
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The Stripe-Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, possibly several v1 entries
// (during a secret rotation) and other entries that are not signatures (v0, secret, destination, payload), which are
// ignored. The body must be the raw bytes Stripe sent, not re-serialized JSON.
export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, nowSeconds: number): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((part) => part.trim().split("="));
  const t = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts.filter(([key, value]) => key === "v1" && value).map(([, value]) => value!.toLowerCase());
  if (!t || !/^\d{1,12}$/.test(t) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  return signatures.some((signature) => sameHex(signature, expected));
}

// For tests and the setup script: the header Stripe would send for this body.
export async function signStripePayload(rawBody: string, secret: string, timestamp: number): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${rawBody}`)}`;
}

// ---------- events ----------

const StripeId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_]{1,200}$`));

export const StripeEvent = z.object({
  id: StripeId("evt"),
  type: z.string().min(1).max(100),
  created: z.number().int().nonnegative(),
  livemode: z.boolean().optional(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
export type StripeEvent = z.infer<typeof StripeEvent>;

const CheckoutCompleted = z.object({
  id: StripeId("cs"),
  mode: z.literal("subscription"),
  status: z.literal("complete"),
  payment_status: z.enum(["paid", "no_payment_required"]),
  customer: StripeId("cus").nullable(),
  subscription: StripeId("sub").nullable(),
});

const Subscription = z.object({
  id: StripeId("sub"),
  status: z.string(),
  customer: StripeId("cus").nullable().optional(),
  items: z.object({ data: z.array(z.object({ price: z.object({ id: z.string() }) })) }).optional(),
});

// What a verified event asks for. The company is NOT in here: it is found from the IDs, through this server's own
// records (src/tenant.ts companyForStripe), never from the event's metadata or client_reference_id.
export type StripeAction =
  | { kind: "checkout"; sessionId: string; customerId: string | null; subscriptionId: string | null }
  | { kind: "subscription"; subscriptionId: string; status: PlanStatus; plan: PaidPlanId | null }
  | { kind: "ignore"; why: string };

export interface StripePrices {
  pro: string; // price_... of the Pro plan
  team: string; // price_... of the Team plan
}

export function planForPrice(priceId: string | undefined, prices: StripePrices): PaidPlanId | null {
  if (!priceId) return null;
  if (priceId === prices.pro) return "pro";
  if (priceId === prices.team) return "team";
  return null;
}

// Stripe's subscription statuses, in this server's three words.
export function statusOf(stripeStatus: string): PlanStatus {
  if (stripeStatus === "active" || stripeStatus === "trialing") return "active";
  if (stripeStatus === "canceled" || stripeStatus === "incomplete_expired") return "canceled";
  return "past_due"; // past_due, unpaid, incomplete, paused: the paid features stop until it is paid
}

export function actionFor(event: StripeEvent, prices: StripePrices): StripeAction {
  if (event.livemode === true) return { kind: "ignore", why: "a live-mode event: this server runs Stripe in test mode only" };
  if (event.type === "checkout.session.completed") {
    const session = CheckoutCompleted.safeParse(event.data.object);
    if (!session.success) return { kind: "ignore", why: "not a completed, paid subscription checkout" };
    return { kind: "checkout", sessionId: session.data.id, customerId: session.data.customer, subscriptionId: session.data.subscription };
  }
  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const subscription = Subscription.safeParse(event.data.object);
    if (!subscription.success) return { kind: "ignore", why: "not a subscription" };
    const status = event.type === "customer.subscription.deleted" ? "canceled" : statusOf(subscription.data.status);
    return {
      kind: "subscription",
      subscriptionId: subscription.data.id,
      status,
      plan: planForPrice(subscription.data.items?.data[0]?.price.id, prices),
    };
  }
  return { kind: "ignore", why: `${event.type} does not change a plan` };
}

// ---------- Checkout ----------

export type StripeFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface CheckoutRequest {
  secretKey: string;
  price: string;
  successUrl: string; // may contain {CHECKOUT_SESSION_ID}
  cancelUrl: string;
  reference: string; // client_reference_id: for people reading the Stripe dashboard only, never trusted on the way back
  idempotencyKey: string; // the same link opened twice makes one session, not two
}

const CreatedSession = z.object({ id: StripeId("cs"), url: z.url() });

// Creates a Checkout session in subscription mode. Card details are typed on Stripe's own page, never in the chat.
// An error answer from Stripe's API. Its message is Stripe's own text about the account or the request (never the
// key or a card), so the Worker logs it: errorKind() alone would only say "Error".
export class StripeApiError extends Error {
  override name = "StripeApiError";
}

export async function createCheckoutSession(request: CheckoutRequest, fetcher: StripeFetch = fetch): Promise<{ id: string; url: string }> {
  if (!request.secretKey.startsWith("sk_test_")) throw new Error("Only a Stripe test-mode key (sk_test_...) may be used.");
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": request.price,
    "line_items[0][quantity]": "1",
    success_url: request.successUrl,
    cancel_url: request.cancelUrl,
    client_reference_id: request.reference,
  });
  const response = await fetcher("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${request.secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": request.idempotencyKey,
    },
    body,
  });
  if (!response.ok) {
    // Stripe's own message (for example "you must set an account or business name") says what to fix in the Stripe
    // account. It never contains the key, so it can go to the logs.
    const error = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
    const message = typeof error?.error?.message === "string" ? `: ${error.error.message.slice(0, 300)}` : ".";
    throw new StripeApiError(`Stripe answered ${response.status} when creating a Checkout session${message}`);
  }
  const created = CreatedSession.safeParse(await response.json());
  if (!created.success) throw new Error("Stripe's answer had no Checkout session ID and URL.");
  return created.data;
}
