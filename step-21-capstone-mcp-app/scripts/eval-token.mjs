// Step 17: sign in once so `npm run evals` can reach the deployed server.
//
// The evals need a real access token for /mcp: part 1 reads the server's tools/list, and part 2 hands the token to
// the Claude API's MCP connector, which calls the read-only tools for you. This script does what Claude or ChatGPT
// does when you connect them: it finds the authorization server from the server's metadata, registers itself as a
// client (Dynamic Client Registration), and runs the OAuth 2.1 code flow with PKCE through a one-time callback on
// 127.0.0.1. You sign in and press Allow in your own browser; the script never sees your password.
//
// It asks only for inventory:read (plus offline_access for a refresh token): the evals call read-only tools, so the
// token cannot write even if something goes wrong. The refresh token and client ID go into .dev.vars, which is
// git-ignored. Run it again whenever `npm run evals` says the sign-in has expired.
//
// Usage: npm run evals:token
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mcpUrlFromWrangler, setDevVar } from "./eval-lib.mjs";

const PORT = 8976;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "inventory:read offline_access";

const mcpUrl = mcpUrlFromWrangler();
const resourceMeta = await getJson(new URL("/.well-known/oauth-protected-resource/mcp", mcpUrl));
const issuer = new URL(resourceMeta.authorization_servers[0]);
// RFC 8414: the issuer's path goes after the well-known name.
const asMeta = await getJson(new URL(`/.well-known/oauth-authorization-server${issuer.pathname}`, issuer));

const registered = await postJson(asMeta.registration_endpoint, {
  client_name: "Stockroom evals (local script)",
  // A native app on this computer: the only kind allowed a plain-http loopback redirect (RFC 8252).
  application_type: "native",
  redirect_uris: [REDIRECT_URI],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  scope: SCOPE,
});

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("base64url");
const authorize = new URL(asMeta.authorization_endpoint);
authorize.search = new URLSearchParams({
  response_type: "code",
  client_id: registered.client_id,
  redirect_uri: REDIRECT_URI,
  scope: SCOPE,
  state,
  code_challenge: challenge,
  code_challenge_method: "S256",
  resource: mcpUrl,
}).toString();

const code = await new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", REDIRECT_URI);
    if (url.pathname !== "/callback") return res.writeHead(404).end();
    const done = (status, text, outcome) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text);
      server.close();
      outcome();
    };
    if (url.searchParams.get("state") !== state) return done(400, "State did not match. Run the script again.", () => reject(new Error("state mismatch")));
    const error = url.searchParams.get("error");
    if (error) return done(400, `Sign-in failed: ${error}`, () => reject(new Error(`authorization failed: ${error}`)));
    done(200, "Signed in. You can close this tab and go back to the terminal.", () => resolve(url.searchParams.get("code")));
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log("Open this link, sign in, pick the company to test with, and press Allow:\n");
    console.log(authorize.toString() + "\n");
    if (process.platform === "win32") spawn("cmd", ["/c", "start", "", authorize.toString().replaceAll("&", "^&")], { stdio: "ignore", detached: true });
  });
  setTimeout(() => {
    server.close();
    reject(new Error("No sign-in within 10 minutes. Run the script again."));
  }, 10 * 60_000).unref();
});

const tokens = await postForm(asMeta.token_endpoint, {
  grant_type: "authorization_code",
  code,
  redirect_uri: REDIRECT_URI,
  client_id: registered.client_id,
  code_verifier: verifier,
  resource: mcpUrl,
});
if (!tokens.refresh_token) throw new Error("The server returned no refresh token (offline_access was not granted).");

setDevVar("EVAL_MCP_CLIENT_ID", registered.client_id);
setDevVar("EVAL_MCP_REFRESH_TOKEN", tokens.refresh_token);
console.log(`Saved the eval sign-in to .dev.vars (scope: ${tokens.scope ?? SCOPE}). Now run: npm run evals`);

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  return res.json();
}

async function postJson(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`POST ${url} failed: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

async function postForm(url, fields) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
  if (!res.ok) throw new Error(`POST ${url} failed: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}
