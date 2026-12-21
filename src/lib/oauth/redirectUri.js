// OAuth redirect_uri construction for the browser authorization-code flow.
//
// The authorization server sends the browser to redirect_uri verbatim, so the
// URI has to name an origin the browser can actually reach:
//
// - Open on a loopback address (localhost / 127.0.0.1 / ::1), the callback has
//   to keep the loopback host the user actually typed. Hardcoding `localhost`
//   for a 127.0.0.1 visit makes the callback a different browser origin, so the
//   postMessage / BroadcastChannel / localStorage relay that auto-confirms the
//   modal never fires.
// - Open on a LAN IP or a public/reverse-proxied domain, the callback must come
//   back to that same origin. A hardcoded `http://localhost:<port>/callback`
//   sends remote browsers to their own loopback (ERR_CONNECTION_REFUSED), and
//   behind an https proxy it produced `http://localhost:443/callback` (#4054).
// - Some provider clients pin a fixed loopback port (codex/chatgpt/xai pair
//   with local CLI listeners) or only accept loopback redirects (Google's
//   installed-app clients), so those stay on loopback regardless of the
//   dashboard origin.
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const GOOGLE_LOOPBACK_ONLY_PROVIDERS = new Set(["gemini-cli", "antigravity"]);
const DEFAULT_APP_PORT = "20128";

export const CODEX_LOOPBACK_REDIRECT_URI = "http://localhost:1455/auth/callback";
export const CHATGPT_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:1456/auth/callback";
export const XAI_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:56121/callback";

/**
 * Whether a hostname refers to the local loopback interface.
 *
 * Preconditions: `hostname` is a hostname string (may be empty/null).
 * Postconditions: true for localhost, 127.0.0.1, ::1 / [::1] and the
 * IPv4-mapped loopback spelling ::ffff:127.0.0.1; whitespace/case tolerated.
 * Side effects: none.
 */
export function isLoopbackHostname(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  if (!host) return false;
  if (LOOPBACK_HOSTNAMES.has(host)) return true;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "::1") return true;
  return bare.startsWith("::ffff:") && bare.slice(7) === "127.0.0.1";
}

/**
 * Public origin the dashboard is being visited on, without a trailing slash.
 *
 * Preconditions: `location` is window.location-like (may be partial or absent).
 * Postconditions: returns `origin` when usable, otherwise rebuilds
 * `protocol//host`; falls back to the default local app origin when no origin
 * or host information exists (SSR / malformed location). Side effects: none.
 */
export function publicBaseUrl(location) {
  const origin = String(location?.origin || "").trim();
  if (origin && origin !== "null") return origin.replace(/\/+$/, "");
  const protocol = location?.protocol || "http:";
  const host = location?.host
    || (location?.hostname ? `${location.hostname}${location.port ? `:${location.port}` : ""}` : "");
  if (!host) return `http://localhost:${DEFAULT_APP_PORT}`;
  return `${protocol}//${host}`.replace(/\/+$/, "");
}

/**
 * Normalise an untrusted origin value to a bare origin.
 *
 * Preconditions: `value` is any value.
 * Postconditions: returns `${scheme}//${host}[:port]` for absolute http/https
 * URLs; returns null for empty, invalid, or non-web-scheme input. Side effects: none.
 */
export function normalizeHttpOrigin(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function firstHeaderValue(raw) {
  return String(raw || "").split(",")[0].trim();
}

// Host header values may carry a port and bracket IPv6 ([::1]:20128).
function hostnameFromHostHeader(host) {
  const h = String(host || "").trim();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end === -1 ? h : h.slice(0, end + 1);
  }
  const colon = h.indexOf(":");
  return colon === -1 ? h : h.slice(0, colon);
}

function getConfiguredBaseUrl() {
  if (typeof process === "undefined") return "";
  return String(process.env.BASE_URL || process.env.NEXT_PUBLIC_BASE_URL || "").trim();
}

// Always returns a scheme without the trailing colon ("http" / "https").
function getUrlProtocol(request) {
  try {
    return new URL(request.url).protocol.replace(/:$/, "");
  } catch {
    return "";
  }
}

/**
 * Resolve the public origin of an incoming server request.
 *
 * Preconditions: `request` is a web Request-like object exposing url/headers
 * (may be partial in tests).
 * Postconditions: never returns a trailing slash.
 * - When the request carries a routable Host / x-forwarded-host, that origin is
 *   returned (matching what the browser visited, even if Base URL is left at
 *   its localhost default).
 * - When Host is loopback but BASE_URL / NEXT_PUBLIC_BASE_URL names a routable
 *   public base (reverse proxy that rewrote Host), the configured base wins.
 * - When the Host matches the configured base's host, the configured base wins
 *   (keeps its public scheme when TLS terminates at the proxy).
 * - Otherwise falls back to the configured base, the request URL origin, then
 *   the default local app origin. Side effects: none.
 */
export function resolveRequestOrigin(request) {
  const configured = getConfiguredBaseUrl().replace(/\/+$/, "");
  let configuredHostname = "";
  try {
    configuredHostname = configured ? new URL(configured).hostname : "";
  } catch {
    configuredHostname = "";
  }

  const headers = request?.headers;
  const host = firstHeaderValue(headers?.get?.("x-forwarded-host"))
    || firstHeaderValue(headers?.get?.("host"));
  const protocol = firstHeaderValue(headers?.get?.("x-forwarded-proto")).replace(/:$/, "")
    || getUrlProtocol(request)
    || "http";

  if (host) {
    const hostname = hostnameFromHostHeader(host);
    if (configured && configuredHostname.toLowerCase() === hostname.toLowerCase()) return configured;
    const hostIsLoopback = isLoopbackHostname(hostname);
    if (!hostIsLoopback) return `${protocol}://${host}`.replace(/\/+$/, "");
    if (configured && configuredHostname && !isLoopbackHostname(configuredHostname)) return configured;
    return `${protocol}://${host}`.replace(/\/+$/, "");
  }

  if (configured) return configured;
  try {
    return new URL(request.url).origin;
  } catch {
    return `http://localhost:${DEFAULT_APP_PORT}`;
  }
}

/**
 * Resolve the dashboard origin for server-side legacy redirects (codex/xai).
 *
 * Preconditions: `request` is the incoming start-proxy request; `candidate` is
 * an optional browser-reported origin (e.g. `app_origin` query param).
 * Postconditions: the normalised candidate when it is an absolute http(s)
 * origin AND either the request Host is loopback (a reverse proxy rewrote it,
 * so the server cannot know the public origin) or the candidate's hostname
 * matches the request Host; otherwise resolveRequestOrigin(request). This keeps
 * a spoofed app_origin from turning the loopback proxy into an open redirect
 * when the request already carries a routable Host. Side effects: none.
 */
export function resolveAppOrigin(request, candidate) {
  const normalized = normalizeHttpOrigin(candidate);
  if (normalized) {
    const headers = request?.headers;
    const host = firstHeaderValue(headers?.get?.("x-forwarded-host"))
      || firstHeaderValue(headers?.get?.("host"));
    const hostname = hostnameFromHostHeader(host);
    if (!host || isLoopbackHostname(hostname)) return normalized;
    try {
      if (hostname.toLowerCase() === new URL(normalized).hostname.toLowerCase()) return normalized;
    } catch {
      // fall through to the request-derived origin
    }
  }
  return resolveRequestOrigin(request);
}

/**
 * Build the redirect_uri handed to a provider's authorization server.
 *
 * Preconditions: `location` is window.location-like; `provider` is a provider id.
 * Postconditions: absolute redirect URI:
 * - codex/chatgpt/xai return their pinned loopback URIs (local CLI proxies);
 * - gemini-cli/antigravity return a loopback URI even on a routable dashboard
 *   origin because Google's installed-app clients reject non-loopback redirects;
 * - every other provider returns `${publicBaseUrl(location)}/callback`, which
 *   keeps the callback on the dashboard's own origin so the modal can
 *   auto-confirm it. Side effects: none.
 */
export function buildOAuthRedirectUri(location, provider) {
  if (provider === "codex") return CODEX_LOOPBACK_REDIRECT_URI;
  if (provider === "chatgpt") return CHATGPT_LOOPBACK_REDIRECT_URI;
  if (provider === "xai") return XAI_LOOPBACK_REDIRECT_URI;

  if (GOOGLE_LOOPBACK_ONLY_PROVIDERS.has(provider) && !isLoopbackHostname(location?.hostname)) {
    const port = location?.port || DEFAULT_APP_PORT;
    return `http://localhost:${port}/callback`;
  }

  return `${publicBaseUrl(location)}/callback`;
}
