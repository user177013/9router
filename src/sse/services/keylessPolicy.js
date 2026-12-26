/**
 * Keyless-mode policy shared by the SSE search and fetch handlers.
 *
 * Pure decision logic: the handlers own credentials, logging and HTTP responses;
 * this module only maps provider capability + request intent + connection setting
 * onto one of four execution orders.
 */

// Upstream statuses that mean "this credential cannot serve right now, but an
// unauthenticated request might": 429 rate limit, 432 plan limit, 433 PAYG limit.
export const KEYLESS_FALLBACK_STATUSES = new Set([429, 432, 433]);

/**
 * Normalize a connection's `providerSpecificData.keylessMode` setting.
 *
 * Preconditions: any value may be passed (reads persisted, user-editable data).
 * Postconditions: returns "prefer", "off" or "auto"; missing/unknown values map to "auto".
 * Side effects: none.
 *
 * @param {unknown} value
 * @returns {"prefer"|"off"|"auto"}
 */
export function normalizeKeylessMode(value) {
  if (typeof value !== "string") return "auto";
  const mode = value.trim().toLowerCase();
  return mode === "prefer" || mode === "off" ? mode : "auto";
}

/**
 * Decide the execution order for one search/fetch request.
 *
 * Preconditions: keylessSupported reflects the provider config carrying a `keyless`
 * descriptor; requestKeyless is the client's explicit boolean override (or undefined).
 * Postconditions: returns
 *   - "keyed-only"    when keyless is unavailable, forbidden, or disabled on the connection;
 *   - "keyless-only"  when the client forced keyless or no credentials exist;
 *   - "keyless-first" when the connection prefers the free tier but has a key to fall back to;
 *   - "keyed-first"   otherwise (paid user: key first, keyless only after quota/plan errors).
 * Side effects: none.
 *
 * @param {object} options
 * @param {boolean} options.keylessSupported
 * @param {boolean} options.hasCredentials
 * @param {boolean|undefined} options.requestKeyless
 * @param {"prefer"|"off"|"auto"} options.connectionMode
 * @returns {"keyless-only"|"keyless-first"|"keyed-first"|"keyed-only"}
 */
export function resolveKeylessPolicy({ keylessSupported, hasCredentials, requestKeyless, connectionMode }) {
  if (!keylessSupported) return "keyed-only";
  if (requestKeyless === true) return "keyless-only";
  if (requestKeyless === false) return "keyed-only";
  const mode = normalizeKeylessMode(connectionMode);
  if (mode === "off") return "keyed-only";
  if (!hasCredentials) return "keyless-only";
  if (mode === "prefer") return "keyless-first";
  return "keyed-first";
}

/**
 * Whether a keyed failure should be retried without credentials.
 *
 * Preconditions: status is the HTTP status of the failed keyed attempt.
 * Postconditions: true for 429/432/433 (rate/plan/PAYG exhaustion), false otherwise.
 * Side effects: none.
 *
 * @param {number|string} status
 * @returns {boolean}
 */
export function shouldFallbackToKeyless(status) {
  return KEYLESS_FALLBACK_STATUSES.has(Number(status));
}
