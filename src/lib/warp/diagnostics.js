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

function redactSensitiveValues(value) {
  return String(value).replace(/(private[\s_-]*key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

export function isWarpTransportError(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (TRANSPORT_ERROR_CODES.has(String(current.code || "").toUpperCase())) return true;
    const message = typeof current === "string" ? current : current.message;
    if (message && /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|socket hang up)\b/i.test(message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

export function createWarpDiagnosticRecord(event, error, context = {}) {
  const message = redactSensitiveValues(typeof error === "string" ? error : error?.message || String(error || "Unknown WARP error"));
  const request = { category: "warp", event };
  for (const key of ["port", "attempt", "upstreamProvider", "upstreamModel", "upstreamStatus"]) {
    if (context[key] !== undefined && context[key] !== null) request[key] = context[key];
  }

  const response = { error: message.slice(0, 2048) };
  const code = context.code || error?.code || error?.cause?.code;
  if (code) response.code = String(code);
  if (context.signal) response.signal = String(context.signal);
  if (context.stderr) {
    response.stderr = redactSensitiveValues(context.stderr).slice(-2048);
  }
  const diagnosis = context.diagnosis || (error && typeof error === "object" ? error.diagnosis : null);
  if (diagnosis) {
    response.diagnosis = {
      cause: diagnosis.cause,
      title: diagnosis.title,
      detail: diagnosis.detail,
      remedy: diagnosis.remedy,
      recoverable: diagnosis.recoverable === true,
    };
  }

  return {
    provider: "warp",
    model: event,
    timestamp: new Date().toISOString(),
    latency: { ttft: 0, total: 0 },
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    request,
    response,
    status: "error",
  };
}
