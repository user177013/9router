// Shared transport-failure taxonomy for child-process tunnel engines. Keeps
// the Tor diagnostics module on the same error vocabulary the WARP engine
// already reports to Usage → Health.

const TRANSPORT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "EAI_AGAIN",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const TRANSPORT_ERROR_PATTERN =
  /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up)\b/i;

/**
 * Classify whether an error represents a broken local tunnel/connection rather
 * than an upstream HTTP failure.
 *
 * Preconditions: error may be an Error, string, or arbitrary thrown value.
 * Postconditions: true when the error or any of its first 5 `cause` links
 *   carries a known transport code or message; false for upstream HTTP errors.
 * Side effects: none.
 */
export function isTransportError(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (TRANSPORT_ERROR_CODES.has(String(current.code || "").toUpperCase())) return true;
    const message = typeof current === "string" ? current : current.message;
    if (message && TRANSPORT_ERROR_PATTERN.test(message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/**
 * Redact credential-looking key/value pairs from a log or error string.
 *
 * Preconditions: value may be any type (coerced with String()).
 * Postconditions: returns the string with `private_key`, `token`, `secret`, and
 *   `password` assignments masked as `[redacted]`.
 */
export function redactSensitiveValues(value) {
  return String(value).replace(/(private[\s_-]*key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}
