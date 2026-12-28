import { HTTP_STATUS } from "../config/runtimeConfig.js";

// A single wait-and-retry hint longer than this is a cooldown, not a burst
// blip: in-place retrying would just delay the fallback, so hand such a 429 to
// account rotation instead. Mirrors antigravity's MAX_RETRY_AFTER_MS.
export const OR_MAX_RETRY_AFTER_MS = 10_000;

/**
 * Decide how long to wait before retrying an OpenRouter-family 429 in place.
 *
 * OpenRouter returns the same HTTP 429 for two different situations (docs:
 * "Handling 429 errors" + "Errors and debugging"); `error.metadata.limit_source`
 * separates them:
 *
 *   - "upstream_provider_shared_pool" — the provider serving the model shed
 *     load (admission-queue timeout). TRANSIENT: a short wait-and-resend on the
 *     same key usually succeeds (retry_after_seconds is ~1s).
 *   - "openrouter_*" (openrouter_free_tier_per_minute, the free-tier daily
 *     50/d cap, openrouter_key_limit, ...) — OpenRouter's own platform window
 *     limit. The daily cap resets hours away, so a same-key retry cannot unlock
 *     it in time. These also carry X-RateLimit-* headers.
 *
 * Kilo Code and Kilo Gateway proxy OpenRouter, so they return the same 429
 * envelope and share this classifier.
 *
 * Preconditions:
 *   - `response` is the upstream response (a 429, or a 5xx).
 *   - `delayMs` is the static registry retry delay for this status.
 * Postconditions:
 *   - Returns a non-negative wait in ms to retry in place, or `false` to veto
 *     in-place retry so account/combo rotation handles the 429.
 * Side effects:
 *   - Reads a clone of the response body; the original body stays intact for
 *     parseError() and the downstream handlers.
 */
export async function resolveOpenRouterRetryDelay(response, delayMs) {
  if (response.status !== HTTP_STATUS.RATE_LIMITED) {
    // 5xx transients use the static registry delay; there is no provider-specific
    // 5xx quirk to override.
    return delayMs;
  }

  let bodyText = "";
  let errorJson = null;
  try {
    const reader = typeof response?.clone === "function" ? response.clone() : response;
    bodyText = await reader.text();
    if (bodyText) errorJson = JSON.parse(bodyText);
  } catch { /* non-JSON / unreadable body → rely on headers only */ }

  const meta = errorJson?.error?.metadata;
  const headers = response?.headers;

  // Platform window limit (incl. the free-tier daily cap). limit_source
  // "openrouter_*" is definitive; X-RateLimit-* headers are the fallback marker
  // when the body lacks limit_source (headers are only ever sent on OpenRouter's
  // own limits, never on upstream shared-pool 429s). A same-key retry can't
  // unlock these in time → rotate to the next key.
  const isPlatformLimit =
    (typeof meta?.limit_source === "string" && meta.limit_source.startsWith("openrouter")) ||
    (typeof headers?.get === "function" && headers.get("X-RateLimit-Reset") != null);
  if (isPlatformLimit) return false;

  // Upstream shared-pool / provider 429 (transient). Retry on a short explicit
  // wait hint, honoring the shortest and capping so a long cooldown still falls
  // through to rotation.
  const signals = [];
  const retryAfter = Number(headers?.get?.("Retry-After"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) signals.push(retryAfter * 1000);
  const retryAfterSec = meta?.retry_after_seconds;
  if (retryAfterSec != null) {
    const ms = Math.round(Number(retryAfterSec) * 1000);
    if (Number.isFinite(ms) && ms > 0) signals.push(ms);
  }
  if (signals.length > 0) {
    const waitMs = Math.min(...signals);
    return waitMs <= OR_MAX_RETRY_AFTER_MS ? waitMs : false;
  }

  // No explicit hint. The legacy "temporarily rate-limited upstream" raw text
  // (older envelope phrasing for the shared-pool case) is transient — do one
  // bounded retry to ride out the blip.
  if (/temporarily rate-limited upstream/i.test(meta?.raw || "")) {
    return Math.min(delayMs, OR_MAX_RETRY_AFTER_MS);
  }

  // Unrecognized / hard 429: don't burn the retry budget. Veto so it propagates
  // to checkFallbackError → account lock + combo/account rotation.
  return false;
}
