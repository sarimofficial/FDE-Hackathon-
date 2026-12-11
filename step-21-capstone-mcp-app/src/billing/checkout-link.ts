// Step 20: the upgrade link. Payment happens on Stripe's page, outside the chat and outside every widget, so the
// tools never hold a checkout: they hand out a LINK to this Worker's /billing/checkout, which creates the Stripe
// Checkout session only when the person opens it.
//
// The link carries a sealed ticket: which company, which person, which plan, until when, with an HMAC (the
// CONFIRMATION_KEY secret, passed in by src/index.ts) so nobody can change the company or the plan in it. The page
// that opens it checks the seal and the expiry, then reads the person's role in D1 AGAIN (a demoted admin's old
// link stops working), creates the session for that company and records it in Neon before sending the browser on.
import { z } from "zod";
import type { TenantContext } from "../tenancy/context";
import type { PaidPlanId } from "./plans";

export const CHECKOUT_LINK_TTL_SECONDS = 30 * 60;

const Ticket = z.object({
  v: z.literal(1),
  org: z.string().min(1).max(100),
  user: z.string().min(1).max(100),
  plan: z.enum(["pro", "team"]),
  exp: z.number().int(),
});
export type CheckoutTicket = z.infer<typeof Ticket>;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function hmacKey(key: string): Promise<CryptoKey> {
  // "checkout-link:" keeps these MACs apart from the confirmation seals made with the same key.
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`checkout-link:${key}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function mintCheckoutTicket(key: string, caller: Pick<TenantContext, "orgId" | "userId">, plan: PaidPlanId, nowSeconds: number): Promise<string> {
  const ticket: CheckoutTicket = { v: 1, org: caller.orgId, user: caller.userId, plan, exp: nowSeconds + CHECKOUT_LINK_TTL_SECONDS };
  const payload = b64url(new TextEncoder().encode(JSON.stringify(ticket)));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(key), new TextEncoder().encode(payload)));
  return `${payload}.${b64url(mac)}`;
}

export type TicketCheck = { ok: true; ticket: CheckoutTicket } | { ok: false; reason: "invalid" | "expired" };

export async function verifyCheckoutTicket(key: string, token: string, nowSeconds: number): Promise<TicketCheck> {
  const [payload, mac, extra] = token.split(".");
  if (!payload || !mac || extra !== undefined || token.length > 2000) return { ok: false, reason: "invalid" };
  let parsed: CheckoutTicket;
  try {
    const good = await crypto.subtle.verify("HMAC", await hmacKey(key), fromB64url(mac), new TextEncoder().encode(payload));
    if (!good) return { ok: false, reason: "invalid" };
    const ticket = Ticket.safeParse(JSON.parse(new TextDecoder().decode(fromB64url(payload))));
    if (!ticket.success) return { ok: false, reason: "invalid" };
    parsed = ticket.data;
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (parsed.exp <= nowSeconds) return { ok: false, reason: "expired" };
  return { ok: true, ticket: parsed };
}

export function checkoutUrl(baseUrl: string, token: string): string {
  return `${baseUrl}/billing/checkout?t=${encodeURIComponent(token)}`;
}
