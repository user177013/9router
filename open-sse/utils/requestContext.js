/**
 * Per-request routing/diagnostic context attached to a request detail row.
 *
 * The four payload fields (request/providerRequest/providerResponse/response)
 * are capped by observabilityMaxJsonSize, and the fields that explain WHY a
 * request was refused or why it succeeded — which egress IP it left through,
 * which proxy pool was picked, which attempt in a retry chain it belongs to,
 * and the provider-minted identity — are small and must stay uncapped. They
 * live in this separate `context` object, which the repo stores verbatim
 * (outside truncateField).
 *
 * All fields are optional; a partial context is still meaningful. `requestId`
 * is shared by every attempt of one client request, `attempt` distinguishes
 * them, so a press + automatic hop-retry reads as a single chain.
 */
import crypto from "node:crypto";

/** Opaque id for one client request; shared across its retry attempts. */
export function newRequestId() {
  return `req_${crypto.randomBytes(8).toString("hex")}`;
}

// Non-enumerable marker the transport layer attaches to a Response describing
// which proxy actually carried the request. Kept off the Headers because a
// fetch Response's header guard is immutable (setting one would require
// cloning the body — costly and fragile for streams). Non-enumerable so JSON
// serialization and equality checks never see it.
export const ROUTE_FIELD = "__9rRoute";

/**
 * Attach the resolved route descriptor to a response object.
 * Preconditions: `response` is the object returned by the fetch path.
 * Postconditions: returns `response` unchanged (same reference); frozen or
 * non-extensible objects are left untouched.
 */
export function attachRoute(response, route) {
  if (!response || typeof response !== "object") return response;
  try {
    Object.defineProperty(response, ROUTE_FIELD, { value: route, enumerable: false, configurable: true });
  } catch { /* frozen response — route just stays unrecorded */ }
  return response;
}

/** Read the descriptor attached by attachRoute(); null when absent. */
export function getResponseRoute(response) {
  return response && typeof response === "object" ? response[ROUTE_FIELD] || null : null;
}

/**
 * Network block an egress IP belongs to, matching how upstream quotas bucket:
 * IPv6 /64 (first 4 hextets), IPv4 /24 (first 3 octets).
 * Handles compressed IPv6 ("::") by expanding the zero run before slicing.
 * Preconditions: `ip` is a string IP literal or falsy.
 * Postconditions: normalized block string, or null when `ip` is falsy.
 */
export function egressBlock(ip) {
  if (!ip) return null;
  const s = String(ip).trim();
  if (!s) return null;
  if (s.includes(":")) {
    // Expand "::" and normalize each hextet (lowercase, no leading zeros) so
    // "0628" and "628" bucket together — textual spelling must not split a block.
    const hasGap = s.includes("::");
    const [left, right] = hasGap ? s.split("::") : [s, ""];
    const l = left ? left.split(":") : [];
    const r = hasGap && right ? right.split(":") : [];
    const fill = hasGap ? new Array(Math.max(0, 8 - l.length - r.length)).fill("0") : [];
    return [...l, ...fill, ...r]
      .slice(0, 4)
      .map((h) => h.toLowerCase().replace(/^0+(?=.)/, ""))
      .join(":");
  }
  return s.split(".").slice(0, 3).join(".");
}

/** scheme://host:port only — strips embedded credentials before persisting. */
export function sanitizeProxyUrl(url) {
  if (!url) return "";
  try {
    const parsed = new URL(String(url));
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "";
  }
}

/** Drop null/undefined/empty-string entries from a flat object; null when emptied. */
export function pruneEmpty(obj) {
  if (!obj || typeof obj !== "object") return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Build the `context` object persisted with a request detail.
 *
 * Preconditions: none; every field may be absent.
 * Postconditions: returns a compact object (empty sub-objects dropped) or null
 * when no field carried information.
 */
export function createRequestContext({
  requestId,
  attempt,
  hops,
  inbound,
  route,
  egress,
  identity,
} = {}) {
  return pruneEmpty({
    requestId: requestId || undefined,
    attempt: Number.isFinite(attempt) ? attempt : undefined,
    hops: pruneEmpty(hops),
    inbound: pruneEmpty(inbound),
    route: pruneEmpty(route),
    egress: pruneEmpty(egress),
    identity: pruneEmpty(identity),
  });
}

/**
 * Per-attempt slice of the request context, built in the account/retry loop.
 * Preconditions: `base` carries at least requestId (or is null).
 * Postconditions: returns a fresh object; `hops` records hops already spent
 * before this attempt, `egress` is the snapshot taken when the attempt began.
 */
export function attemptContext(base, { attempt, warpHops = 0, torHops = 0, egress, route } = {}) {
  return {
    ...(base || {}),
    attempt,
    hops: { warp: warpHops, tor: torHops },
    ...(egress ? { egress } : {}),
    ...(route ? { route } : {}),
  };
}

/**
 * Merge provider-specific identity fields into an existing context object.
 * Mutates `context` in place so an executor result can enrich the same object
 * the detail builder will persist.
 * Postconditions: returns the (possibly new) context; no-op when `identity`
 * is empty.
 */
export function attachIdentity(context, identity) {
  const merged = pruneEmpty(identity);
  if (!merged) return context || null;
  if (!context || typeof context !== "object") return createRequestContext({ identity: merged });
  context.identity = { ...(context.identity || {}), ...merged };
  return context;
}
