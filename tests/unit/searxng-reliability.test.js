import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import { probeSearchProvider } from "../../open-sse/handlers/search/health.js";

const SEARXNG_CONFIG = {
  id: "searxng",
  baseUrl: "http://localhost:8888/search",
  method: "GET",
  authType: "none",
  authHeader: "none",
  searchTypes: ["web", "news"],
  defaultMaxResults: 5,
  maxMaxResults: 50,
  timeoutMs: 10000,
};

function jsonResults() {
  return new Response(JSON.stringify({
    results: [{ title: "Article", url: "https://example.com/a", content: "Preview" }],
  }), { headers: { "content-type": "application/json" } });
}

function networkError(code) {
  const err = new TypeError("fetch failed");
  err.cause = { code };
  return err;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SearXNG transport failures", () => {
  it("surfaces the transport code and a SearXNG hint instead of bare 'fetch failed'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw networkError("ECONNREFUSED"); }));

    const result = await handleSearchCore({
      body: { query: "latest release" },
      provider: { id: "searxng" },
      providerConfig: SEARXNG_CONFIG,
      credentials: null,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toContain("ECONNREFUSED");
    expect(result.error).toContain("is SearXNG running at http://localhost:8888");
    // A refused port is deterministic — no point replaying it.
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("replays once on a stale-connection error and succeeds on the second attempt", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(networkError("ECONNRESET"))
      .mockResolvedValueOnce(jsonResults());
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSearchCore({
      body: { query: "latest release" },
      provider: { id: "searxng" },
      providerConfig: SEARXNG_CONFIG,
      credentials: null,
    });

    expect(result.success, result.error).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a POST search (body may create state)", async () => {
    const postConfig = { ...SEARXNG_CONFIG, id: "tavily", method: "POST" };
    const fetchMock = vi.fn(async () => { throw networkError("ECONNRESET"); });
    vi.stubGlobal("fetch", fetchMock);
    // A POST provider needs credentials, otherwise it short-circuits at 401.
    const result = await handleSearchCore({
      body: { query: "latest release" },
      provider: { id: "tavily" },
      providerConfig: { ...postConfig, authType: "apikey", authHeader: "bearer" },
      credentials: { apiKey: "secret" },
    });
    expect(result.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("explains the 403 JSON-format misconfiguration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Forbidden", { status: 403 })));

    const result = await handleSearchCore({
      body: { query: "latest release" },
      provider: { id: "searxng" },
      providerConfig: SEARXNG_CONFIG,
      credentials: null,
    });

    expect(result.status).toBe(403);
    expect(result.error).toMatch(/settings\.yml/);
  });
});

describe("probeSearchProvider", () => {
  it("reports an unreachable endpoint with an actionable hint when the port is closed", async () => {
    const fetchMock = vi.fn(async () => { throw networkError("ECONNREFUSED"); });
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeSearchProvider({ providerId: "searxng", providerConfig: SEARXNG_CONFIG });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("unreachable");
    expect(result.code).toBe("ECONNREFUSED");
    expect(result.hint).toMatch(/Nothing is listening at http:\/\/localhost:8888/);
    // The /healthz probe failed, so the search probe is skipped (only 1 call).
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports ready when /healthz and the JSON search probe both succeed", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/healthz")) return new Response("OK", { status: 200 });
      return jsonResults();
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeSearchProvider({ providerId: "searxng", providerConfig: SEARXNG_CONFIG });

    expect(result.ok).toBe(true);
    expect(result.origin).toBe("http://localhost:8888");
  });

  it("flags a SearXNG whose JSON format is disabled (403)", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/healthz")) return new Response("OK", { status: 200 });
      return new Response("Forbidden", { status: 403 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeSearchProvider({ providerId: "searxng", providerConfig: SEARXNG_CONFIG });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("json_disabled");
    expect(result.hint).toMatch(/search\.formats/);
  });

  it("flags a non-JSON 200 response (wrong URL / JSON not enabled)", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/healthz")) return new Response("OK", { status: 200 });
      return new Response("<html>search page</html>", { status: 200, headers: { "content-type": "text/html" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeSearchProvider({ providerId: "searxng", providerConfig: SEARXNG_CONFIG });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("non_json");
  });

  it("reports a timeout when the endpoint hangs", async () => {
    const fetchMock = vi.fn((url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        reject(err);
      });
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeSearchProvider({
      providerId: "searxng",
      providerConfig: { ...SEARXNG_CONFIG, timeoutMs: 25 },
    });

    expect(result.ok).toBe(false);
    expect(["timeout", "unreachable"]).toContain(result.error);
  });
});
