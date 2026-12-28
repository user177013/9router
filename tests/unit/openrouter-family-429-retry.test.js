// OpenRouter-family 429 handling: OpenRouter, Kilo Code and Kilo Gateway all
// return the same envelope through the proxy, so they share one classifier.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { resolveOpenRouterRetryDelay, OR_MAX_RETRY_AFTER_MS } = await import("../../open-sse/executors/openrouter429.js");
const { OpenRouterExecutor } = await import("../../open-sse/executors/openrouter.js");
const { getExecutor, hasSpecializedExecutor } = await import("../../open-sse/executors/index.js");
const { PROVIDERS } = await import("../../open-sse/providers/index.js");

function throttled429(body, headers = {}) {
  return new Response(body == null ? "" : JSON.stringify(body), {
    status: 429,
    headers: { "content-type": "application/json", ...headers },
  });
}

function platformLimit(source, headers = {}) {
  return throttled429({
    error: {
      message: "Rate limit exceeded",
      code: 429,
      metadata: { limit_source: source },
    },
  }, headers);
}

function sharedPool(hint, raw = "prime-intellect/intellect-4:free is temporarily rate-limited upstream.") {
  return throttled429({
    error: {
      message: "Provider returned error",
      code: 429,
      metadata: {
        raw,
        provider_name: "PrimeIntellect",
        ...(hint != null ? { retry_after_seconds: hint } : {}),
      },
    },
  });
}

describe("resolveOpenRouterRetryDelay — platform limits veto in-place retry", () => {
  it.each([
    "openrouter_free_tier_per_minute",
    "openrouter_key_limit",
    "openrouter_daily_free_tier_cap",
  ])("vetoes %s", async (source) => {
    expect(await resolveOpenRouterRetryDelay(platformLimit(source, { "retry-after": "1" }), 2000)).toBe(false);
  });

  it("vetoes a body-less platform limit via X-RateLimit-Reset", async () => {
    const res = throttled429({ error: { message: "Rate limit exceeded" } }, { "X-RateLimit-Reset": "1798384771" });
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(false);
  });

  it("vetoes a platform limit even when a short retry hint is present", async () => {
    const res = throttled429({
      error: { metadata: { limit_source: "openrouter_free_tier_per_minute", retry_after_seconds: 1 } },
    }, { "retry-after": "1" });
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(false);
  });
});

describe("resolveOpenRouterRetryDelay — transient shared-pool retry", () => {
  it("honors retry_after_seconds from the OpenRouter metadata envelope", async () => {
    expect(await resolveOpenRouterRetryDelay(sharedPool(1), 2000)).toBe(1000);
  });

  it("honors the Retry-After header when metadata has no hint", async () => {
    const res = sharedPool(null);
    res.headers.set("Retry-After", "2");
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(2000);
  });

  it("takes the shortest of Retry-After and retry_after_seconds", async () => {
    const res = sharedPool(5);
    res.headers.set("Retry-After", "1");
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(1000);
  });

  it("vetoes a hint longer than the 10s cap so rotation handles the cooldown", async () => {
    expect(await resolveOpenRouterRetryDelay(sharedPool(30), 2000)).toBe(false);
    expect(await resolveOpenRouterRetryDelay(sharedPool(11), 2000)).toBe(false);
    expect(await resolveOpenRouterRetryDelay(sharedPool(OR_MAX_RETRY_AFTER_MS / 1000), 2000)).toBe(OR_MAX_RETRY_AFTER_MS);
  });

  it("falls back to a bounded static retry on the legacy raw phrasing without a hint", async () => {
    const res = sharedPool(null);
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(2000);
    expect(await resolveOpenRouterRetryDelay(res, 60_000)).toBe(OR_MAX_RETRY_AFTER_MS);
  });

  it("vetoes an unrecognized 429", async () => {
    const res = throttled429({ error: { message: "some hard failure", metadata: { raw: "quota exhausted" } } });
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(false);
  });

  it("falls back to headers when the body is not JSON", async () => {
    const res = new Response("<html>Too Many Requests</html>", { status: 429, headers: { "Retry-After": "1" } });
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(1000);
  });

  it("leaves the original response body intact for downstream parsing", async () => {
    const res = sharedPool(1);
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(1000);
    const body = await res.json();
    expect(body.error.metadata.provider_name).toBe("PrimeIntellect");
  });

  it("passes the static delay through for non-429 statuses", async () => {
    const res = new Response("", { status: 503 });
    expect(await resolveOpenRouterRetryDelay(res, 2000)).toBe(2000);
  });
});

describe("OpenRouter-family executor wiring", () => {
  it.each([
    ["openrouter", "openrouter"],
    ["kilocode", "kilocode"],
    ["kc", "kilocode"],
    ["kilo-gateway", "kilo-gateway"],
    ["kgw", "kilo-gateway"],
    ["kilogateway", "kilo-gateway"],
  ])("routes %s through OpenRouterExecutor with provider id %s", (id, provider) => {
    expect(hasSpecializedExecutor(id)).toBe(true);
    const executor = getExecutor(id);
    expect(executor).toBeInstanceOf(OpenRouterExecutor);
    expect(executor.provider).toBe(provider);
  });

  it.each(["openrouter", "kilocode", "kilo-gateway"])("opts %s into 3 in-place 429 attempts", (id) => {
    expect(PROVIDERS[id].retry[429].attempts).toBe(3);
  });

  it("keeps each provider's own base URL and auth hooks", () => {
    const creds = { apiKey: "k", providerSpecificData: { orgId: "org-1" } };
    const kilo = getExecutor("kilocode");
    expect(kilo.buildUrl("prime-intellect/intellect-4:free", true, 0, creds))
      .toBe("https://api.kilo.ai/api/openrouter/chat/completions");
    expect(kilo.buildHeaders(creds, true)["X-Kilocode-OrganizationID"]).toBe("org-1");
    expect(getExecutor("kilo-gateway").buildUrl("prime-intellect/intellect-4:free", true, 0, creds))
      .toBe("https://api.kilo.ai/api/gateway/chat/completions");
  });
});

describe("OpenRouterExecutor retries the proxied shared-pool 429 in place", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  function ok() {
    return new Response(JSON.stringify({ id: "chatcmpl-1", choices: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  it.each(["openrouter", "kilocode", "kilo-gateway"])("retries a 1s shared-pool 429 on %s", async (provider) => {
    fetchMock
      .mockResolvedValueOnce(sharedPool(0.01))
      .mockResolvedValueOnce(ok());
    const executor = getExecutor(provider);
    const out = await executor.execute({
      model: "prime-intellect/intellect-4:free",
      body: { model: "prime-intellect/intellect-4:free", messages: [] },
      stream: true,
      credentials: { apiKey: "k", providerSpecificData: { orgId: "org-1" } },
    });
    expect(out.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a platform limit on kilocode and returns the 429", async () => {
    fetchMock.mockResolvedValueOnce(platformLimit("openrouter_free_tier_per_minute"));
    const out = await getExecutor("kilocode").execute({
      model: "prime-intellect/intellect-4:free",
      body: { model: "prime-intellect/intellect-4:free", messages: [] },
      stream: true,
      credentials: { apiKey: "k" },
    });
    expect(out.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
