// The fetch transport for Client ID Metadata Documents (CIMD).
//
// When Claude or ChatGPT connects, its client ID is an HTTPS URL, for example
// https://chatgpt.com/oauth/client.json. Better Auth's cimd() plugin fetches that
// document through this function. Better Auth ships a fetcher for Node.js only
// (it pins DNS answers with Node's socket APIs), so on Workers we supply our own.
//
// Why this is safe enough on Workers: the request leaves through Cloudflare's
// network, so it cannot reach this Worker's private network (there is none) or
// the machine it runs on. What we still enforce here:
//   - HTTPS only, no user name or password in the URL, no IP-address hosts
//     (blocks http://127.0.0.1-style tricks).
//   - Redirects are refused (301, 302, 303, 307, 308): the document must live at
//     the exact URL the client claims. 304 Not Modified still passes, because
//     the plugin revalidates its cached copy with If-None-Match.
//   - A timeout, so a slow host cannot hold the sign-in open.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 5_000;

export class MetadataFetchError extends Error {}

function checkUrl(input: RequestInfo | URL): URL {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") throw new MetadataFetchError("Client metadata must be fetched over HTTPS.");
  if (url.username || url.password) throw new MetadataFetchError("Client metadata URLs may not contain credentials.");
  // An IPv4 literal (digits and dots) or an IPv6 literal (in brackets) is refused:
  // a real client publishes its document on a domain name.
  if (/^[\d.]+$/.test(url.hostname) || url.hostname.startsWith("[") || url.hostname === "localhost") {
    throw new MetadataFetchError("Client metadata must be on a public domain name, not an IP address or localhost.");
  }
  return url;
}

// fetchImpl is the global fetch in production; tests pass a stub.
export function createMetadataFetch(fetchImpl: typeof fetch = fetch) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = checkUrl(input);
    const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
    // redirect: "manual" returns a 3xx response instead of following it.
    const response = await fetchImpl(url.toString(), { ...init, redirect: "manual", signal });
    if (REDIRECT_STATUSES.has(response.status)) {
      throw new MetadataFetchError(`Client metadata at ${url.origin} answered with a redirect (${response.status}); redirects are not followed.`);
    }
    return response;
  };
}
