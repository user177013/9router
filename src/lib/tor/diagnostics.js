import { isTransportError, redactSensitiveValues } from "../network/transportError.js";

export const isTorTransportError = isTransportError;

export function createTorDiagnosticRecord(event, error, context = {}) {
  const message = redactSensitiveValues(
    typeof error === "string" ? error : error?.message || String(error || "Unknown Tor error")
  );
  const request = { category: "tor", event };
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
    provider: "tor",
    model: event,
    timestamp: new Date().toISOString(),
    latency: { ttft: 0, total: 0 },
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    request,
    response,
    status: "error",
  };
}
