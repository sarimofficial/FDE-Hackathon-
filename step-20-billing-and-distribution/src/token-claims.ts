// Step 16: our own check of a verified access token's claims, run right after Better Auth's requireMcpAuth.
//
// requireMcpAuth already checks the signature (against this server's own keys), the issuer, the audience and the
// expiry. This second check is deliberately small and written here so the rules are visible and tested in this repo
// (test/security.test.ts), and so a later change to the library's defaults cannot quietly loosen them:
// - iss: exactly this server's Better Auth issuer;
// - aud: names this server's /mcp, and nothing outside this server (a token minted for another service, or for
//   several services at once, is refused: no confused deputy, and no token passthrough in either direction);
// - exp: present and in the future, and the token's whole life is short (an access token here lives one hour);
// - sub and azp: present (who the token is for, and which client app holds it).
// The company claim (org_id) and the membership are checked next, by resolveTenant, against D1.

export const MAX_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60; // far above the real 1 hour, far below "forever"

export type ClaimsCheck = { ok: true } | { ok: false; reason: string };

export interface ExpectedClaims {
  issuer: string; // Better Auth's issuer: the base URL plus /api/auth
  audience: string; // this server's MCP endpoint, https://<worker>/mcp
  nowSeconds: number;
}

export function checkAccessTokenClaims(claims: Record<string, unknown>, expected: ExpectedClaims): ClaimsCheck {
  if (claims.iss !== expected.issuer) return { ok: false, reason: "the token was issued by another server" };

  const audiences = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  if (!audiences.includes(expected.audience)) return { ok: false, reason: "the token is not meant for this server" };
  // Better Auth may add its own userinfo endpoint as a second audience. Anything on another origin is refused.
  const origin = new URL(expected.audience).origin;
  const foreign = audiences.some((value) => typeof value !== "string" || !sameOrigin(value, origin));
  if (foreign) return { ok: false, reason: "the token is also meant for another service" };

  const exp = claims.exp;
  if (typeof exp !== "number") return { ok: false, reason: "the token has no expiry" };
  if (exp <= expected.nowSeconds) return { ok: false, reason: "the token has expired" };
  const issuedAt = typeof claims.iat === "number" ? claims.iat : expected.nowSeconds;
  if (exp - issuedAt > MAX_TOKEN_LIFETIME_SECONDS) return { ok: false, reason: "the token lives too long" };

  if (typeof claims.sub !== "string" || claims.sub === "") return { ok: false, reason: "the token names no person" };
  if (typeof claims.azp !== "string" || claims.azp === "") return { ok: false, reason: "the token names no client app" };
  return { ok: true };
}

function sameOrigin(value: string, origin: string): boolean {
  try {
    return new URL(value).origin === origin;
  } catch {
    return false;
  }
}
