// One-click disposable API key payload. Kept separate from the endpoint page
// so the 24-hour contract is unit-testable without rendering the client.
export const DISPOSABLE_KEY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Build the POST /api/keys body for a disposable test key.
 *
 * Preconditions: `now` is a valid Date.
 * Postconditions: returns an object whose `expiresAt` is exactly
 * `DISPOSABLE_KEY_TTL_MS` after `now` (ISO-8601) and whose `name` carries a
 * second-precision local timestamp so rapid repeat clicks stay distinguishable
 * in the key list.
 */
export function disposableKeyPayload(now = new Date()) {
  const stamp = now.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return {
    name: `Disposable ${stamp}`,
    expiresAt: new Date(now.getTime() + DISPOSABLE_KEY_TTL_MS).toISOString(),
  };
}
