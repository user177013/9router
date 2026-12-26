/**
 * Reachability probe for self-hosted (no-auth) search providers.
 *
 * The dashboard labels every no-auth provider "Ready" without contacting it, and
 * the search handler only discovers a dead endpoint on the first real query. This
 * probe checks the deployment-configured endpoint so callers can report the truth
 * before a query fails with an opaque "fetch failed".
 */

import { buildSearchRequest } from "./callers.js";
import { fetchPublic } from "../../../src/shared/utils/ssrfGuard.js";

const HEALTH_TIMEOUT_MS = 2000;
const SEARCH_PROBE_TIMEOUT_MS = 8000;

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function unreachableResult({ providerId, origin, err, timeoutMs }) {
  const code = err?.cause?.code || err?.code || null;
  const isTimeout = err?.name === "AbortError";
  if (isTimeout) {
    return {
      ok: false,
      error: "timeout",
      code: null,
      message: `${providerId} did not respond within ${timeoutMs}ms`,
      hint: `No response from ${origin || "the configured endpoint"}. The instance may be starting or overloaded.`,
      origin,
    };
  }
  const target = origin || "the configured endpoint";
  let hint;
  if (code === "ECONNREFUSED") {
    hint = providerId === "searxng"
      ? `Nothing is listening at ${target}. Start SearXNG (e.g. docker run -d --restart unless-stopped -p 8888:8080 searxng/searxng) or point SEARXNG_URL at a running instance.`
      : `Nothing is listening at ${target}. Start the service or fix its endpoint.`;
  } else if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    hint = `Host not found — check the configured endpoint (${target}).`;
  } else {
    hint = `Request to ${target} failed: ${err?.message || err}`;
  }
  return {
    ok: false,
    error: "unreachable",
    code,
    message: `${providerId} unreachable: ${err?.message || "network error"}`,
    hint,
    origin,
  };
}

/**
 * Probe a dedicated search provider's configured endpoint.
 *
 * Preconditions: providerConfig.baseUrl is the deployment-configured endpoint
 * (trusted, may be loopback/private).
 * Postconditions: resolves (never rejects) to
 *   { ok: true, status, origin } or
 *   { ok: false, status?, error, code, message, hint, origin }.
 * Side effects: performs at most two GET requests (SearXNG /healthz + a tiny
 * JSON search probe) bounded by timeouts.
 */
export async function probeSearchProvider({ providerId, providerConfig }) {
  const origin = originOf(providerConfig?.baseUrl);
  if (!origin) {
    return {
      ok: false,
      error: "bad_config",
      code: null,
      message: `${providerId} has no usable baseUrl`,
      hint: providerId === "searxng"
        ? "Set SEARXNG_URL to the SearXNG /search endpoint (e.g. http://localhost:8888/search)."
        : "Configure a valid baseUrl for this provider.",
      origin: "",
    };
  }
  const trustedOrigins = [origin];

  // SearXNG exposes /healthz. Checking it first fails fast when the port is
  // closed (refused in ~1ms) instead of waiting out the full search timeout.
  if (providerId === "searxng") {
    const healthTimeoutMs = Math.min(HEALTH_TIMEOUT_MS, providerConfig.timeoutMs || HEALTH_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), healthTimeoutMs);
    let healthErr = null;
    try {
      await fetchPublic(`${origin}/healthz`, { method: "GET", signal: controller.signal }, { trustedOrigins });
    } catch (err) {
      healthErr = err;
    } finally {
      clearTimeout(timer);
    }
    // An HTTP error status from a live server resolves (does not throw), so a
    // throw here is a transport failure and the port is genuinely unreachable.
    if (healthErr) return unreachableResult({ providerId, origin, err: healthErr, timeoutMs: healthTimeoutMs });
  }

  let request;
  try {
    request = buildSearchRequest(
      { id: providerId, ...providerConfig },
      {
        query: "ping",
        searchType: providerConfig.searchTypes?.[0] || "web",
        maxResults: 1,
        // The probe carries no credentials, so a keyless-capable config must use its keyless tier.
        keyless: !!providerConfig?.keyless,
      }
    );
  } catch (err) {
    return {
      ok: false,
      error: "bad_config",
      code: null,
      message: err?.message || `${providerId} configuration is invalid`,
      hint: null,
      origin,
    };
  }

  const timeoutMs = Math.min(providerConfig.timeoutMs || SEARCH_PROBE_TIMEOUT_MS, SEARCH_PROBE_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchPublic(request.url, { ...request.init, signal: controller.signal }, {
      trustedOrigins,
      maxRedirects: providerConfig.maxRedirects,
    });
    clearTimeout(timer);

    if (resp.status === 403) {
      return {
        ok: false,
        status: 403,
        error: "json_disabled",
        message: `${providerId} returned 403 for format=json`,
        hint: providerId === "searxng"
          ? 'SearXNG only serves formats listed in settings.yml. Add "json" under search.formats and restart the instance.'
          : "The endpoint rejected the request (403).",
        origin,
      };
    }
    if (resp.status === 429) {
      return {
        ok: false,
        status: 429,
        error: "rate_limited",
        message: `${providerId} rate-limited the probe (429)`,
        hint: "The instance's limiter is blocking this client. Add the caller IP to server.limiter pass_ip or disable the limiter for local use.",
        origin,
      };
    }
    if (!resp.ok) {
      const detail = (await resp.text().catch(() => "")).slice(0, 200);
      return {
        ok: false,
        status: resp.status,
        error: "http_error",
        message: `${providerId} returned ${resp.status}${detail ? `: ${detail}` : ""}`,
        hint: `The instance answered but reported an error (${resp.status}).`,
        origin,
      };
    }

    // A 200 that isn't the JSON search payload means JSON output is disabled or
    // the URL points at the HTML frontend instead of /search.
    const body = await resp.text().catch(() => "");
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (!parsed || !Array.isArray(parsed.results)) {
      return {
        ok: false,
        status: resp.status,
        error: "non_json",
        message: `${providerId} returned a non-JSON response`,
        hint: providerId === "searxng"
          ? 'Enable "json" under search.formats in SearXNG settings.yml and confirm the URL ends with /search.'
          : "The endpoint did not return the expected JSON payload.",
        origin,
      };
    }
    return { ok: true, status: resp.status, origin };
  } catch (err) {
    clearTimeout(timer);
    return unreachableResult({ providerId, origin, err, timeoutMs });
  }
}
