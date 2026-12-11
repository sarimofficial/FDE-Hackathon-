// Sign a STAGING test user in without a browser, and call /mcp as them.
//
// Staging's test companies (scripts/staging-setup.mjs) belong to test users whose passwords live only in the
// git-ignored .env.staging-users and in the CI secrets. This file walks the same OAuth 2.1 flow Claude and
// ChatGPT walk, with the same pages the browser would load (src/pages.ts): discover the authorization server,
// register a client, open /authorize with PKCE, sign in, choose the company, allow, and swap the code for a token.
// So the token is an ordinary one: the server checks its signature, audience, company and scopes as usual.
//
// It refuses to run against anything but a staging address, so a test password can never be tried on production.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

// The deployed addresses come from wrangler.jsonc (each environment's BETTER_AUTH_URL), so the workers.dev subdomain
// of the Cloudflare account is written in one place only. wrangler.jsonc has whole-line // comments only.
const wranglerJson = JSON.parse(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n"),
);
export const STAGING_URL = wranglerJson.env.staging.vars.BETTER_AUTH_URL;
export const PRODUCTION_URL = wranglerJson.env.production.vars.BETTER_AUTH_URL;
const REDIRECT_URI = "http://127.0.0.1:8977/callback"; // never listened on: the code is read from the redirect

export function requireStaging(base) {
  if (!/^https:\/\/learn-mcp-step-21-staging\./.test(base)) throw new Error(`Refusing to sign in test users at ${base}: staging only.`);
  if (base.includes("workers-subdomain-not-set")) throw new Error("Staging is not deployed yet: set env.staging's BETTER_AUTH_URL in wrangler.jsonc.");
}

// A tiny cookie jar: Better Auth keeps the session in cookies between the steps of the flow.
class Jar {
  #cookies = new Map();
  take(response) {
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      this.#cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  }
  header() {
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

/** Sign in as a staging test user, for one company, and return an access token for staging's /mcp. */
export async function signInForToken({ base = STAGING_URL, email, password, company, scope = "inventory:read inventory:write" }) {
  requireStaging(base);
  const mcpUrl = `${base}/mcp`;
  const resource = await getJson(`${base}/.well-known/oauth-protected-resource/mcp`);
  const issuer = new URL(resource.authorization_servers[0]);
  const as = await getJson(new URL(`/.well-known/oauth-authorization-server${issuer.pathname}`, issuer));
  const client = await send(as.registration_endpoint, {
    json: {
      client_name: "Stockroom staging checks (script)",
      application_type: "native",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope,
    },
  });

  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const authorize = new URL(as.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: mcpUrl,
  }).toString();

  const jar = new Jar();
  let next = await redirectOf(authorize, jar); // the sign-in page
  for (let hop = 0; hop < 8; hop++) {
    const page = new URL(next, base);
    if (next.startsWith(REDIRECT_URI)) {
      if (page.searchParams.get("state") !== state) throw new Error("state did not match");
      const code = page.searchParams.get("code");
      if (!code) throw new Error(`no code: ${page.searchParams.get("error") ?? "unknown error"}`);
      const tokens = await send(as.token_endpoint, {
        form: { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: client.client_id, code_verifier: verifier, resource: mcpUrl },
      });
      return tokens.access_token;
    }
    // Each page posts back its own signed query as oauth_query, exactly like the browser script does.
    const oauth_query = page.search.slice(1);
    const auth = (path, json) => send(`${base}/api/auth${path}`, { json: { ...json, oauth_query }, jar, origin: base });
    if (page.pathname === "/sign-in") {
      next = (await auth("/sign-in/email", { email, password })).url ?? (await auth("/oauth2/continue", {})).url;
    } else if (page.pathname === "/select-company") {
      const companies = await send(`${base}/api/auth/organization/list`, { jar, origin: base });
      const chosen = companies.find((c) => c.name === company) ?? (companies.length === 1 ? companies[0] : undefined);
      if (!chosen) throw new Error(`${email} has no company called ${company}`);
      await auth("/organization/set-active", { organizationId: chosen.id });
      next = (await auth("/oauth2/continue", { postLogin: true })).url;
    } else if (page.pathname === "/consent") {
      next = (await auth("/oauth2/consent", { accept: true })).url;
    } else if (page.href.startsWith(as.authorization_endpoint)) {
      next = await redirectOf(page, jar);
    } else {
      throw new Error(`unexpected step in the sign-in flow: ${page.pathname}`);
    }
    if (!next) throw new Error(`the sign-in flow stopped at ${page.pathname}`);
  }
  throw new Error("the sign-in flow did not finish");
}

/** One JSON-RPC call to staging's /mcp with a user's token. */
let rpcId = 0;
export async function mcp(token, method, params = {}, base = STAGING_URL) {
  requireStaging(base);
  const id = ++rpcId;
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const body = await res.text();
  if (!res.ok) return { httpStatus: res.status, error: body.slice(0, 300) };
  const messages = res.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)))
    : [JSON.parse(body)];
  return messages.find((m) => m.id === id) ?? {};
}

async function redirectOf(url, jar) {
  const res = await fetch(url, { redirect: "manual", headers: { cookie: jar.header() } });
  jar.take(res);
  const location = res.headers.get("location");
  if (location) return location;
  // To a script (not a browser page load), Better Auth answers { redirect: true, url } with HTTP 200 instead.
  const data = await res.json().catch(() => ({}));
  if (data.url) return data.url;
  throw new Error(`expected a redirect from ${new URL(url).pathname}, got HTTP ${res.status}`);
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return res.json();
}

async function send(url, { json, form, jar, origin } = {}) {
  const headers = {};
  if (jar) headers.cookie = jar.header();
  if (origin) headers.origin = origin;
  let body;
  if (json) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form);
  }
  const res = await fetch(url, { method: body ? "POST" : "GET", headers, body, redirect: "manual" });
  jar?.take(res);
  const text = await res.text();
  if (!res.ok) throw new Error(`${body ? "POST" : "GET"} ${new URL(url).pathname} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
