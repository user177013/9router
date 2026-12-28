// Pure request-health classification and aggregation shared by the health API
// and the Usage → Health dashboard. No DB/React imports so it stays unit-testable.

/**
 * Operator-facing failure taxonomy. Keys are stable identifiers persisted only in
 * derived API responses; labels/hints are UI copy.
 */
export const ERROR_CLASS_META = {
  rate_limit: {
    label: "Rate limit",
    tone: "warning",
    hint: "429 or a provider quota window — the account cooled down and traffic moved to another route",
  },
  quota: {
    label: "Quota / billing",
    tone: "warning",
    hint: "Plan, credits, or billing limit exhausted",
  },
  auth: {
    label: "Auth",
    tone: "danger",
    hint: "401/403 — key invalid, expired, or forbidden",
  },
  model_not_found: {
    label: "Model unavailable",
    tone: "danger",
    hint: "404 — model missing, retired, or not enabled for this account",
  },
  bad_request: {
    label: "Bad request",
    tone: "info",
    hint: "400/413/422 — rejected input (context length, schema, parameters)",
  },
  overloaded: {
    label: "Overloaded",
    tone: "warning",
    hint: "503/529 — provider capacity or high demand",
  },
  upstream: {
    label: "Upstream 5xx",
    tone: "danger",
    hint: "Provider-side server error",
  },
  timeout: {
    label: "Timeout",
    tone: "warning",
    hint: "Gateway timeout or mid-stream stall",
  },
  network: {
    label: "Network",
    tone: "danger",
    hint: "Connection refused/reset, DNS, proxy, or tunnel failure",
  },
  stream_error: {
    label: "Stream error",
    tone: "danger",
    hint: "Stream failed after HTTP 200 was already sent",
  },
  client_abort: {
    label: "Client aborted",
    tone: "neutral",
    hint: "Caller disconnected or cancelled — not a provider fault",
  },
  unknown: {
    label: "Other",
    tone: "neutral",
    hint: "Unclassified failure",
  },
};

// Message rules run before status rules because several providers signal rate
// limits/quota with 400/403/413 bodies. Order is precedence.
const TEXT_RULES = [
  ["rate_limit", /(rate[\s_-]?limit|too many requests|tokens per minute|requests per minute|\btpm\b|\brpm\b)/i],
  ["quota", /(quota|insufficient[_\s-]?credit|credit balance|billing|payment required|usage limit|exceeded your current)/i],
  ["auth", /(invalid api key|unauthorized|authentication|forbidden|token expired|expired token|session expired|invalid_grant|re-?authoriz|permission denied|not authorized)/i],
  ["model_not_found", /(model[\s_-]?not[\s_-]?found|no such model|unknown model|model is not supported|does not exist|not supported for model)/i],
  ["bad_request", /(context length|maximum context|too many tokens|max_tokens|invalid request|bad request|malformed|message too long|payload too large|unsupported parameter|invalid parameter)/i],
  ["timeout", /(timeout|timed out|timed_out|stall|deadline exceeded|etimedout|esockettimedout|idle timeout)/i],
  ["network", /(econnrefused|econnreset|econnaborted|ehostunreach|enetunreach|epipe|eai_again|err_socket_closed|und_err_socket|socket hang up|fetch failed|network error|proxy error)/i],
  ["overloaded", /(overloaded|over capacity|high demand|service unavailable)/i],
  ["stream_error", /(stream error|stream failed|stream terminated|stream interrupted|streaming failed)/i],
  ["upstream", /(internal server error|bad gateway|upstream error|server error)/i],
];

const STATUS_CLASS = {
  400: "bad_request",
  401: "auth",
  402: "quota",
  403: "auth",
  404: "model_not_found",
  406: "model_not_found",
  408: "timeout",
  409: "upstream",
  413: "bad_request",
  422: "bad_request",
  429: "rate_limit",
  500: "upstream",
  502: "upstream",
  503: "overloaded",
  504: "timeout",
  520: "upstream",
  521: "upstream",
  522: "upstream",
  524: "timeout",
  529: "overloaded",
};

/**
 * Coerce a persisted error payload into displayable text.
 * @param {unknown} value
 * @returns {string} never null; object payloads fall back to their message or JSON
 */
export function normalizeErrorText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const msg = value.message ?? value.error ?? value.msg;
    if (typeof msg === "string") return msg;
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return String(value);
}

function toStatusCode(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}

function toLatency(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * Bucket one failed row into an operator-facing error class.
 * Preconditions: none (accepts missing/odd fields).
 * Postconditions: returns a key of ERROR_CLASS_META.
 * @param {{statusCode?: number|string|null, errorText?: unknown, rowStatus?: string}} failure
 * @returns {string}
 */
export function classifyFailure({ statusCode = null, errorText = "", rowStatus = "" } = {}) {
  const row = String(rowStatus || "").toLowerCase();
  const code = toStatusCode(statusCode);
  const text = normalizeErrorText(errorText).slice(0, 2000);

  if (row === "aborted") {
    // A mid-stream stall is recorded as an error; an aborted row with a stall
    // reason still points at the provider rather than the caller.
    return /(stall|timed? out|timeout)/i.test(text) ? "timeout" : "client_abort";
  }
  if (code === 499) return "client_abort";

  for (const [key, pattern] of TEXT_RULES) {
    if (pattern.test(text)) return key;
  }
  if (code && STATUS_CLASS[code]) return STATUS_CLASS[code];
  if (code && code >= 500) return "upstream";
  if (code && code >= 400) return "bad_request";
  // No HTTP status recorded means the failure happened after a 200 was sent.
  if (!code && text) return "stream_error";
  return "unknown";
}

/**
 * Classify a requestDetails row into an outcome bucket plus error class.
 * Outcomes: success | failure | aborted (client-side) | pending | ignored.
 * @param {object} row
 * @returns {{outcome: string, errorClass: string|null, statusCode: number|null, errorText: string}}
 */
export function classifyRequestRow(row) {
  const status = String(row?.status || "").toLowerCase();
  const statusCode = toStatusCode(row?.statusCode);
  const errorText = normalizeErrorText(row?.errorText).slice(0, 2000);

  if (status === "streaming") {
    return { outcome: "pending", errorClass: null, statusCode, errorText };
  }
  if (status === "aborted") {
    const errorClass = classifyFailure({ statusCode, errorText, rowStatus: "aborted" });
    return { outcome: errorClass === "client_abort" ? "aborted" : "failure", errorClass, statusCode, errorText };
  }
  if (status === "error" || status === "failed" || status === "failure") {
    const errorClass = classifyFailure({ statusCode, errorText, rowStatus: status });
    return { outcome: errorClass === "client_abort" ? "aborted" : "failure", errorClass, statusCode, errorText };
  }
  if (status === "success" || status === "ok" || status === "completed") {
    return { outcome: "success", errorClass: null, statusCode, errorText };
  }
  return { outcome: "ignored", errorClass: null, statusCode, errorText };
}

function newerFailure(current, next) {
  if (!current) return next;
  if (!next.timestamp) return current;
  if (!current.timestamp) return next;
  return next.timestamp >= current.timestamp ? next : current;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

// Providers below this many attempts have too little signal to rank on rate.
export const LOW_SAMPLE_ATTEMPTS = 5;

/**
 * Rank providers from worst to best success rate, demoting low-sample providers.
 * Preconditions: entries carry attempts, failures, successRate, and provider.
 * Postconditions: providers with at least LOW_SAMPLE_ATTEMPTS attempts come
 *   first in ascending successRate order (null rates last in each tier), then
 *   higher attempts, higher failures, and provider id. Low-sample providers
 *   sort after all enough-sample providers so a 1/1 fluke never outranks real
 *   traffic.
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareProvidersByWorstSuccess(a, b) {
  const aSparse = (a.attempts || 0) < LOW_SAMPLE_ATTEMPTS;
  const bSparse = (b.attempts || 0) < LOW_SAMPLE_ATTEMPTS;
  if (aSparse !== bSparse) return aSparse ? 1 : -1;

  const ra = a.successRate ?? Infinity;
  const rb = b.successRate ?? Infinity;
  if (ra !== rb) {
    if (ra === Infinity) return 1;
    if (rb === Infinity) return -1;
    return ra - rb;
  }
  return (
    (b.attempts || 0) - (a.attempts || 0) ||
    (b.failures || 0) - (a.failures || 0) ||
    String(a.provider).localeCompare(String(b.provider))
  );
}

function topErrorClass(errorClasses) {
  const entries = Object.entries(errorClasses || {});
  if (!entries.length) return null;
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries[0][0];
}

function createEntity() {
  return {
    attempts: 0,
    successes: 0,
    failures: 0,
    aborted: 0,
    pending: 0,
    errorClasses: {},
    lastError: null,
    lastSuccess: null,
    lastFailure: null,
    latencies: [],
  };
}

function markLatest(entity, field, timestamp) {
  if (timestamp && (!entity[field] || timestamp > entity[field])) {
    entity[field] = timestamp;
  }
}

function finalizeEntity(entity) {
  const latencies = entity.latencies.sort((a, b) => a - b);
  const attempts = entity.successes + entity.failures;
  const totalLatency = latencies.reduce((sum, n) => sum + n, 0);
  return {
    attempts,
    successes: entity.successes,
    failures: entity.failures,
    aborted: entity.aborted,
    pending: entity.pending,
    successRate: attempts ? entity.successes / attempts : null,
    errorClasses: entity.errorClasses,
    topError: topErrorClass(entity.errorClasses),
    lastError: entity.lastError,
    lastSuccess: entity.lastSuccess,
    lastFailure: entity.lastFailure,
    avgLatencyMs: latencies.length ? Math.round(totalLatency / latencies.length) : null,
    p95LatencyMs: percentile(latencies, 95),
  };
}

/**
 * Aggregate classified request rows into provider, model, and error-class stats.
 *
 * Preconditions: rows are plain objects shaped like the requestDetails health
 *   projection ({ timestamp, provider, model, status, statusCode, errorText, latencyMs }).
 * Postconditions: pure; returns summary, providers, models, errorClasses, window
 *   and recording metadata. Success rate denominator is successes + failures;
 *   client aborts and in-flight rows are reported separately and never penalize
 *   a provider.
 * @param {Array<object>} rows
 * @param {{window?: object|null, recording?: object|null, period?: string|null}} [meta]
 */
export function aggregateRequestHealth(rows = [], { window: windowMeta = null, recording = null, period = null } = {}) {
  const providerMap = new Map();
  const modelMap = new Map();
  const classMap = new Map();
  let successes = 0;
  let failures = 0;
  let aborted = 0;
  let pending = 0;
  let ignored = 0;
  let minTs = null;
  let maxTs = null;

  const ensureProvider = (provider) => {
    let entity = providerMap.get(provider);
    if (!entity) {
      entity = { provider, ...createEntity() };
      providerMap.set(provider, entity);
    }
    return entity;
  };
  const ensureModel = (provider, model) => {
    const key = `${provider}\u0000${model}`;
    let entity = modelMap.get(key);
    if (!entity) {
      entity = { provider, model, ...createEntity() };
      modelMap.set(key, entity);
    }
    return entity;
  };

  for (const row of rows || []) {
    const ts = row?.timestamp || null;
    if (ts) {
      if (!minTs || ts < minTs) minTs = ts;
      if (!maxTs || ts > maxTs) maxTs = ts;
    }
    const provider = row?.provider || "unknown";
    const model = row?.model || "unknown";
    const classified = classifyRequestRow(row);
    const providerEntity = ensureProvider(provider);
    const modelEntity = ensureModel(provider, model);

    if (classified.outcome === "ignored") {
      ignored += 1;
      continue;
    }
    if (classified.outcome === "pending") {
      pending += 1;
      providerEntity.pending += 1;
      modelEntity.pending += 1;
      continue;
    }
    if (classified.outcome === "aborted") {
      aborted += 1;
      providerEntity.aborted += 1;
      modelEntity.aborted += 1;
      continue;
    }
    if (classified.outcome === "success") {
      successes += 1;
      providerEntity.successes += 1;
      modelEntity.successes += 1;
      markLatest(providerEntity, "lastSuccess", ts);
      markLatest(modelEntity, "lastSuccess", ts);
      const latency = toLatency(row?.latencyMs);
      if (latency != null) {
        providerEntity.latencies.push(latency);
        modelEntity.latencies.push(latency);
      }
      continue;
    }

    failures += 1;
    providerEntity.failures += 1;
    modelEntity.failures += 1;
    markLatest(providerEntity, "lastFailure", ts);
    markLatest(modelEntity, "lastFailure", ts);
    providerEntity.errorClasses[classified.errorClass] = (providerEntity.errorClasses[classified.errorClass] || 0) + 1;
    modelEntity.errorClasses[classified.errorClass] = (modelEntity.errorClasses[classified.errorClass] || 0) + 1;

    const failure = {
      class: classified.errorClass,
      status: classified.statusCode,
      message: classified.errorText.slice(0, 240),
      timestamp: ts,
    };
    providerEntity.lastError = newerFailure(providerEntity.lastError, failure);
    modelEntity.lastError = newerFailure(modelEntity.lastError, failure);

    let classEntry = classMap.get(classified.errorClass);
    if (!classEntry) {
      classEntry = { key: classified.errorClass, count: 0, lastFailure: null, sample: null };
      classMap.set(classified.errorClass, classEntry);
    }
    classEntry.count += 1;
    markLatest(classEntry, "lastFailure", ts);
    if (classified.errorText && (!classEntry.sample || (ts && ts >= (classEntry.sample.timestamp || "")))) {
      classEntry.sample = failure;
    }
  }

  const providers = [...providerMap.values()]
    .map((entity) => {
      const finalized = finalizeEntity(entity);
      return { provider: entity.provider, ...finalized };
    })
    .sort(compareProvidersByWorstSuccess);

  const allModels = [...modelMap.values()]
    .map((entity) => {
      const finalized = finalizeEntity(entity);
      return { provider: entity.provider, model: entity.model, ...finalized };
    })
    .sort((a, b) => b.failures - a.failures || b.attempts - a.attempts || a.model.localeCompare(b.model));
  const failingModelCount = allModels.filter((m) => m.failures > 0).length;

  const errorClasses = [...classMap.values()]
    .map((entry) => {
      const meta = ERROR_CLASS_META[entry.key] || ERROR_CLASS_META.unknown;
      return {
        key: entry.key,
        label: meta.label,
        tone: meta.tone,
        hint: meta.hint,
        count: entry.count,
        share: failures ? entry.count / failures : 0,
        lastFailure: entry.lastFailure,
        sample: entry.sample,
      };
    })
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const attempts = successes + failures;
  const summary = {
    attempts,
    successes,
    failures,
    aborted,
    pending,
    ignored,
    successRate: attempts ? successes / attempts : null,
    providerCount: providers.length,
    modelCount: allModels.length,
    failingModelCount,
    errorClassCount: errorClasses.length,
  };

  const window = windowMeta || {
    from: minTs,
    to: maxTs,
    count: (rows || []).length,
    capped: false,
    maxRecords: null,
    periodStart: null,
    scanLimitHit: false,
  };

  return {
    summary,
    providers,
    models: allModels.slice(0, 60),
    errorClasses,
    window,
    recording,
    period,
  };
}
