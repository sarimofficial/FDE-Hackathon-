// Webhook delivery (step 15): the URL check, the signature, the verification challenge and the POST itself.
//
// A webhook URL comes from a client, so it is untrusted input that makes OUR server send a request. Without
// checks, a subscriber could point it at an internal address (a cloud metadata service, an admin panel on
// localhost) and use this server to reach it (server-side request forgery, SSRF). Cloudflare Workers cannot
// reach private networks anyway, but the step asks us not to rely on the platform, so the server checks it
// itself, at subscribe time and again before every send:
//   1. https only, no user name or password in the URL, the default port;
//   2. the host is not a local name (localhost, *.local, *.internal...) or a private, loopback, link-local or
//      reserved IP address, written in any form (the URL parser turns 0x7f.1 or 2130706433 into 127.0.0.1);
//   3. every address the name resolves to (over DNS-over-HTTPS) is public;
//   4. redirects are never followed: a 3xx answer is a failed delivery, not a new address to try.
//
// The message format follows the Events extension's webhook delivery (Standard Webhooks): a JSON body and
// three headers, webhook-id, webhook-timestamp and webhook-signature ("v1," + base64 HMAC-SHA256 of
// "<id>.<timestamp>.<body>", keyed with the subscriber's whsec_ secret), so the receiver can check that the
// message is from this server and has not been replayed.
import { z } from "zod";

export const WEBHOOK_TIMEOUT_MS = 5_000;
export const MAX_URL_LENGTH = 2_048;

// Looks up a host name's addresses. Production asks Cloudflare's DNS-over-HTTPS; the tests pass their own.
export type Resolver = (host: string) => Promise<string[]>;
export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
export interface WebhookDeps {
  fetch: Fetcher;
  resolve: Resolver;
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

const LOCAL_NAMES = [/^localhost$/, /\.localhost$/, /\.local$/, /\.internal$/, /\.home\.arpa$/, /\.lan$/, /\.intranet$/, /\.corp$/];

// ---------- addresses ----------

function ipv4Parts(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => n <= 255) ? numbers : null;
}

function privateIpv4([a, b, c]: number[]): boolean {
  return (
    a === 0 || // "this network"
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b! >= 64 && b! <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, including the cloud metadata address 169.254.169.254
    (a === 172 && b! >= 16 && b! <= 31) || // private
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, documentation
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // documentation
    (a === 203 && b === 0 && c === 113) || // documentation
    a! >= 224 // multicast, reserved and broadcast
  );
}

// Expands an IPv6 address to its eight 16-bit groups (with an IPv4 tail turned into two groups).
function ipv6Groups(text: string): number[] | null {
  let address = text.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (tail) {
    const v4 = ipv4Parts(tail[1]!);
    if (!v4) return null;
    address = address.slice(0, -tail[1]!.length) + `${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...rest];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

function privateIpv6(groups: number[]): boolean {
  const [g0, , , , , g5, g6, g7] = groups;
  const allZeroUpTo = (n: number) => groups.slice(0, n).every((group) => group === 0);
  if (allZeroUpTo(7) && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  // An IPv4 address inside IPv6 (::ffff:a.b.c.d, ::a.b.c.d, 64:ff9b::a.b.c.d): judge the IPv4 address.
  const embedded = [g6! >> 8, g6! & 255, g7! >> 8, g7! & 255];
  if (allZeroUpTo(5) && (g5 === 0xffff || g5 === 0)) return privateIpv4(embedded);
  if (g0 === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return privateIpv4(embedded);
  return (
    (g0! & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (g0! & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (g0! & 0xff00) === 0xff00 || // multicast
    (g0 === 0x2001 && groups[1] === 0x0db8) // documentation
  );
}

// True for any address a webhook must never reach. Anything that is not a well-formed address counts as private.
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "");
  const v4 = ipv4Parts(bare);
  if (v4) return privateIpv4(v4);
  const v6 = bare.includes(":") ? ipv6Groups(bare) : null;
  return v6 ? privateIpv6(v6) : true;
}

const isIpLiteral = (host: string) => ipv4Parts(host) !== null || host.startsWith("[");

// ---------- the URL check ----------

// The checks that need no network: the shape of the URL and of its host.
export function checkUrlShape(raw: string): UrlCheck {
  if (raw.length > MAX_URL_LENGTH) return { ok: false, reason: `The webhook URL is longer than ${MAX_URL_LENGTH} characters.` };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The webhook URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The webhook URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The webhook URL must not carry a user name or password." };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "The webhook URL must use the default https port (443)." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIpLiteral(host)) {
    if (isPrivateAddress(host)) return { ok: false, reason: "The webhook URL points to a private, local or reserved address." };
    return { ok: true, url };
  }
  if (!host.includes(".") || LOCAL_NAMES.some((pattern) => pattern.test(host))) {
    return { ok: false, reason: "The webhook URL points to a local host name." };
  }
  return { ok: true, url };
}

// The full check: the shape, then every address the host name resolves to.
export async function checkWebhookUrl(raw: string, resolve: Resolver): Promise<UrlCheck> {
  const shape = checkUrlShape(raw);
  if (!shape.ok) return shape;
  const host = shape.url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIpLiteral(host)) return shape;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { ok: false, reason: "The webhook URL's host name could not be looked up." };
  }
  if (addresses.length === 0) return { ok: false, reason: "The webhook URL's host name has no address." };
  if (addresses.some(isPrivateAddress)) return { ok: false, reason: "The webhook URL's host name resolves to a private, local or reserved address." };
  return shape;
}

// Cloudflare's DNS-over-HTTPS JSON API: the A and AAAA records of a name.
const DnsAnswer = z.object({ Status: z.number(), Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional() });
export const dohResolve: Resolver = async (host) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`DNS lookup failed: HTTP ${response.status}`);
    const answer = DnsAnswer.parse(await response.json());
    // Status 0 is NOERROR; 3 (NXDOMAIN) means no such name. Type 1 is A, 28 is AAAA (CNAMEs are followed by the resolver).
    for (const record of answer.Answer ?? []) if (record.type === 1 || record.type === 28) addresses.push(record.data);
  }
  return addresses;
};

export const productionWebhookDeps: WebhookDeps = { fetch: (input, init) => fetch(input, init), resolve: dohResolve };

// ---------- secrets and signatures ----------

// The subscriber's secret: "whsec_" and the base64 of 24 to 64 random bytes (the Events extension's rule).
export function secretBytes(secret: string): Uint8Array | null {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return null;
  try {
    const bytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (char) => char.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

export async function signature(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const bytes = secretBytes(secret);
  if (!bytes) throw new Error("Not a valid webhook secret.");
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

// Compares two strings in time that does not depend on where they first differ.
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

// ---------- sending ----------

export type SendResult =
  | { kind: "delivered"; status: number }
  | { kind: "retry"; note: string } // worth trying again later
  | { kind: "gone"; note: string } // the receiver said 410: the subscription is removed
  | { kind: "rejected"; note: string }; // will not get better by retrying (413, a redirect, a refused URL)

export interface WebhookMessage {
  url: string;
  secret: string;
  subscriptionId: string;
  id: string; // webhook-id: the same on every retry of this message, so the receiver can drop a copy
  body: string;
}

export async function postWebhook(message: WebhookMessage, deps: WebhookDeps, now = Date.now()): Promise<SendResult> {
  // Checked again before every send: a name that resolved to a public address at subscribe time may not now.
  const check = await checkWebhookUrl(message.url, deps.resolve);
  if (!check.ok) return { kind: "rejected", note: check.reason };
  const timestamp = Math.floor(now / 1000);
  let response: Response;
  try {
    response = await deps.fetch(check.url.toString(), {
      method: "POST",
      redirect: "manual", // never follow a redirect to an address that was not checked
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": message.id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signature(message.secret, message.id, timestamp, message.body),
        "x-mcp-subscription-id": message.subscriptionId,
      },
      body: message.body,
    });
  } catch (error) {
    return { kind: "retry", note: `no answer (${(error as Error).name})` };
  }
  // The body is never read beyond what is needed: a receiver's answer is not trusted data.
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return { kind: "delivered", status: response.status };
  if (response.status >= 300 && response.status < 400) return { kind: "rejected", note: `HTTP ${response.status}: redirects are not followed` };
  if (response.status === 410) return { kind: "gone", note: "HTTP 410: the receiver ended the subscription" };
  if (response.status === 413) return { kind: "rejected", note: "HTTP 413: the receiver refused the size" };
  return { kind: "retry", note: `HTTP ${response.status}` };
}

// ---------- verification ----------

// Before a NEW subscription is saved, the server proves that the endpoint wants these events: it POSTs a signed
// {"type":"verification","challenge":"..."} and the endpoint must answer 2xx with {"challenge":"<the same>"}.
// This stops anyone from subscribing a stranger's URL and flooding it.
export async function verifyEndpoint(url: string, secret: string, subscriptionId: string, deps: WebhookDeps): Promise<{ ok: true } | { ok: false; reason: string }> {
  const check = await checkWebhookUrl(url, deps.resolve);
  if (!check.ok) return { ok: false, reason: check.reason };
  const challenge = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const id = `verify_${crypto.randomUUID()}`;
  const body = JSON.stringify({ type: "verification", challenge });
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await deps.fetch(check.url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signature(secret, id, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    });
  } catch (error) {
    return { ok: false, reason: `The endpoint did not answer the verification request (${(error as Error).name}).` };
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: `The endpoint answered the verification request with HTTP ${response.status}.` };
  }
  // At most 4 KB of the answer is read.
  const text = (await response.text()).slice(0, 4096);
  let echoed: unknown;
  try {
    echoed = (JSON.parse(text) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  if (typeof echoed !== "string" || !sameText(echoed, challenge)) return { ok: false, reason: "The endpoint did not echo the verification challenge." };
  return { ok: true };
}
