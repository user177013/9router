/**
 * Search Dispatcher — routes /v1/search requests to dedicated search APIs
 * or chat-based LLM search wrappers, with retry-friendly error envelope.
 *
 * Dependency map:
 *   provider.searchConfig    → dedicated search API (callers + normalizers)
 *   provider.searchViaChat   → wrap chat-completions (chatSearch.js)
 */

import { buildSearchRequest } from "./callers.js";
import { normalizeSearchResponse } from "./normalizers.js";
import { handleChatSearch } from "./chatSearch.js";
import { fetchPublic } from "../../../src/shared/utils/ssrfGuard.js";

const GLOBAL_TIMEOUT_MS = 15000;
const NON_RETRIABLE = new Set([400, 401, 403, 404]);

const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

/** Normalize and validate query string. */
function sanitizeQuery(query) {
  if (CONTROL_CHAR_RE.test(query)) return { error: "Query contains invalid control characters" };
  const clean = query.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!clean) return { error: "Query is empty after normalization" };
  return { clean };
}

// Strip non-ASCII chars from header values (HTTP headers must be ByteString).
function sanitizeHeaders(headers) {
  if (!headers) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = typeof v === "string" ? v.replace(/[^\x00-\xFF]/g, "").trim() : v;
  }
  return out;
}

/** Build a JSON Response wrapper used by the auth layer. */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
  });
}

/** Wrap an error result with a Response object so the auth wrapper can return it directly. */
function errorResult(status, error) {
  return {
    success: false,
    status,
    error,
    response: jsonResponse({ error: { message: error, code: status } }, status)
  };
}

/** Wrap a success payload. */
function successResult(data) {
  return { success: true, data, response: jsonResponse(data, 200) };
}

/** Origin of the deployment-configured endpoint, which may legitimately be internal. */
function configuredOrigin(providerConfig) {
  try {
    return [new URL(providerConfig.baseUrl).origin];
  } catch {
    return [];
  }
}

// Codes that mean "nothing answered at the configured endpoint" (as opposed to the
// endpoint replying with an HTTP error). Self-hosted providers (SearXNG) fail this
// way when their process is down; surfacing it turns a bare "fetch failed" into an
// actionable message.
const UNREACHABLE_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

// Transport errors that mean the socket died before a response arrived. An
// idempotent GET (SearXNG) can be replayed once on a new connection, mirroring
// proxyAwareFetch's stale-keepalive replay for chat traffic.
const STALE_TRANSPORT_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]);
const STALE_TRANSPORT_SUBSTRINGS = ["other side closed", "socket hang up"];

function isStaleTransportError(err) {
  if (!err || err.name === "AbortError") return false;
  const code = err?.cause?.code || err?.code || "";
  if (STALE_TRANSPORT_CODES.has(code)) return true;
  const message = `${err.message || ""} ${err.cause?.message || ""}`.toLowerCase();
  return STALE_TRANSPORT_SUBSTRINGS.some((sub) => message.includes(sub));
}

function redactSecret(text, token) {
  if (!token || typeof text !== "string") return text;
  return text.replaceAll(token, "[redacted]");
}

// Node's fetch puts the transport reason in `err.cause` (ECONNREFUSED, ENOTFOUND,
// certificate errors) and leaves `err.message` as the generic "fetch failed".
function describeNetworkFailure({ providerId, err, url, timeoutMs, token }) {
  const isTimeout = err?.name === "AbortError";
  const code = err?.cause?.code || err?.code || null;
  const base = redactSecret(err?.message || String(err), token);
  let origin = "";
  try { origin = new URL(url).origin; } catch { /* keep empty */ }

  let message = `${providerId} ${isTimeout ? "timeout" : "error"}: ${base}`;
  if (code) message += ` (${code})`;
  if (isTimeout) {
    message += ` after ${timeoutMs}ms`;
  } else if (code && UNREACHABLE_NETWORK_CODES.has(code)) {
    const target = origin || "the configured endpoint";
    message += providerId === "searxng"
      ? ` — is SearXNG running at ${target}? Set SEARXNG_URL for a remote or container instance.`
      : ` — is the service running at ${target}?`;
  }
  return message;
}

/**
 * Run a single dedicated search provider attempt.
 *
 * Keyless is available only when the provider config carries a `keyless` descriptor.
 * Without one, a missing token still fails fast at 401 exactly as before.
 *
 * @param {object}  options
 * @param {boolean} [options.keyless] true = force keyless, false = forbid, undefined = auto (when no token)
 * @param {object|null} [options.proxyOptions] provider-level proxy options for stateless traffic
 * @returns {Promise<{success:boolean, status?:number, error?:string, data?:object}>}
 */
async function tryDedicatedProvider({ provider, providerConfig, body, credentials, log, globalStartTime, keyless: keylessOption, proxyOptions }) {
  const startTime = Date.now();
  const token = credentials?.apiKey || credentials?.accessToken || undefined;
  const keylessCfg = providerConfig.keyless;
  const keyless = keylessCfg ? (keylessOption === true || (keylessOption !== false && !token)) : false;

  if (providerConfig.authType !== "none" && !token && !keyless) {
    return { success: false, status: 401, error: `No credentials for provider: ${provider.id}` };
  }

  const params = {
    query: body.query,
    searchType: body.search_type || (providerConfig.searchTypes?.[0] || "web"),
    maxResults: Math.min(body.max_results || providerConfig.defaultMaxResults || 5, providerConfig.maxMaxResults || 100),
    token,
    keyless,
    country: body.country,
    language: body.language,
    timeRange: body.time_range,
    offset: body.offset,
    domainFilter: body.domain_filter,
    contentOptions: body.content_options,
    providerOptions: body.provider_options,
    providerSpecificData: credentials?.providerSpecificData
  };

  let url, init;
  try {
    ({ url, init } = buildSearchRequest({ id: provider.id, ...providerConfig }, params));
  } catch (err) {
    return { success: false, status: 400, error: err?.message || `Invalid request for ${provider.id}` };
  }

  // Timeout = min(provider timeout, remaining global)
  const remaining = GLOBAL_TIMEOUT_MS - (Date.now() - globalStartTime);
  const timeout = Math.min(providerConfig.timeoutMs || 10000, Math.max(remaining, 1000));
  // GET searches are idempotent, so a transport failure (stale pooled socket)
  // gets one replay. POST bodies that may create state keep a single attempt.
  const maxAttempts = (init.method || "GET").toUpperCase() === "GET" ? 2 : 1;

  log?.info?.("SEARCH", `${provider.id} | "${params.query.slice(0, 80)}" | type=${params.searchType}`);

  try {
    let resp;
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        // The provider's own endpoint is admin-configured and may be internal
        // (self-hosted SearXNG on loopback / a private Docker network). Client
        // overrides and every redirect still go through the SSRF guard.
        resp = await fetchPublic(url, { ...init, headers: sanitizeHeaders(init.headers), signal: controller.signal }, {
          trustedOrigins: configuredOrigin(providerConfig),
          maxRedirects: providerConfig.maxRedirects,
          proxyOptions,
        });
        clearTimeout(timer);
        break;
      } catch (err) {
        clearTimeout(timer);
        const canRetry = attempt + 1 < maxAttempts && !controller.signal.aborted && isStaleTransportError(err);
        if (!canRetry) throw err;
        log?.warn?.("SEARCH", `${provider.id} stale connection (${err?.cause?.code || err?.message}), retrying once`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      const detail = (token ? errText.replaceAll(token, "[redacted]") : errText).slice(0, 200);
      log?.error?.("SEARCH", `${provider.id} ${resp.status}: ${detail}`);
      let error = `${provider.id} returned ${resp.status}: ${detail}`;
      if (provider.id === "searxng" && resp.status === 403) {
        error += ' — enable "json" under search.formats in SearXNG settings.yml';
      }
      return { success: false, status: resp.status, error };
    }
    const data = await resp.json();
    const normalized = normalizeSearchResponse(provider.id, data, params.query, params.searchType);
    // TinyFish uses fixed 10-result pages; offset within a page is applied locally.
    const pageOffset = provider.id === "tinyfish" && Number.isInteger(params.offset) && params.offset > 0
      ? params.offset % 10 : 0;
    const results = normalized.results.slice(pageOffset, pageOffset + params.maxResults);
    const duration = Date.now() - startTime;
    const usage = {
      queries_used: 1,
      // Keyless queries are not billed to the configured account.
      search_cost_usd: keyless ? 0 : (providerConfig.costPerQuery ?? null),
    };
    if (Number.isFinite(providerConfig.creditsPerResult)) {
      usage.provider_credits_used = results.length * providerConfig.creditsPerResult;
    }

    return {
      success: true,
      data: {
        provider: provider.id,
        query: params.query,
        results,
        answer: null,
        usage,
        ...(normalized.pagination ? { pagination: normalized.pagination } : {}),
        metrics: { response_time_ms: duration, upstream_latency_ms: duration, total_results_available: normalized.totalResults },
        errors: []
      }
    };
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    const status = isTimeout ? 504 : 502;
    const error = describeNetworkFailure({ providerId: provider.id, err, url, timeoutMs: timeout, token });
    log?.error?.("SEARCH", error);
    return { success: false, status, error };
  }
}

/**
 * Core search handler. Dispatches to dedicated API or chat-based LLM.
 * Same calling convention as handleEmbeddingsCore: returns `{success, response, status?, error?}`.
 *
 * @param {object}   options
 * @param {object}   options.body            Sanitized body from auth wrapper
 * @param {object}   options.provider        Provider entry from AI_PROVIDERS
 * @param {object}   [options.providerConfig] Provider's searchConfig (if dedicated)
 * @param {object|null} options.credentials  Provider credentials
 * @param {boolean}  [options.keyless]       Explicit keyless override; falls back to body.provider_options.keyless
 * @param {object|null} [options.proxyOptions] Provider-level proxy options for stateless traffic
 * @param {object}   [options.log]           Logger
 */
export async function handleSearchCore({ body, provider, providerConfig, credentials, log, keyless, proxyOptions }) {
  const globalStartTime = Date.now();

  // 1. Sanitize query
  const { clean, error: sanitizeError } = sanitizeQuery(body.query || "");
  if (sanitizeError) return errorResult(400, sanitizeError);
  const normalizedBody = { ...body, query: clean };

  // 2. Route: dedicated search API takes priority over chat-based
  let result;
  if (providerConfig) {
    const rawKeyless = keyless !== undefined ? keyless : body.provider_options?.keyless;
    const requestedKeyless = typeof rawKeyless === "boolean" ? rawKeyless : undefined;
    result = await tryDedicatedProvider({
      provider,
      providerConfig,
      body: normalizedBody,
      credentials,
      log,
      globalStartTime,
      keyless: requestedKeyless,
      proxyOptions
    });
  } else if (provider.searchViaChat) {
    result = await handleChatSearch({
      provider: provider.id,
      query: clean,
      maxResults: normalizedBody.max_results,
      model: provider.searchViaChat.defaultModel,
      credentials,
      log
    });
  } else {
    return errorResult(400, `Provider ${provider.id} does not support web search`);
  }

  if (result.success) return successResult(result.data);

  // 3. Failover within global timeout for retriable errors
  if (
    !NON_RETRIABLE.has(result.status || 0) &&
    Date.now() - globalStartTime < GLOBAL_TIMEOUT_MS &&
    provider.searchViaChat &&
    providerConfig
  ) {
    log?.warn?.("SEARCH", `${provider.id} dedicated failed (${result.status}), falling back to chat-based search`);
    const fallback = await handleChatSearch({
      provider: provider.id,
      query: clean,
      maxResults: normalizedBody.max_results,
      model: provider.searchViaChat.defaultModel,
      credentials,
      log
    });
    if (fallback.success) return successResult(fallback.data);
  }

  return errorResult(result.status || 502, result.error || "Search failed");
}
