// Provider-level proxy for stateless (keyless / no-auth) web search and fetch.
//
// Four layers under test:
//   1. resolveProviderProxyOptions — settings.providerStrategies pool selection,
//      rotation across active pools, and the disabled default.
//   2. fetchPublic — per-hop proxyAwareFetch when proxyOptions is supplied, and
//      SSRF redirect re-validation still running between hops.
//   3. handleSearchCore — keyless search routes through proxyAwareFetch (via
//      fetchPublic) when proxyOptions is present and keeps global fetch otherwise.
//   4. handleFetchCore — same transport split for the fetch providers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
const proxyFetchMock = vi.hoisted(() => vi.fn());

vi.mock("node:dns", () => ({
  default: { promises: { lookup: lookupMock } },
  promises: { lookup: lookupMock },
}));

vi.mock("@/models", () => ({
  getProxyPoolById: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
}));

vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: proxyFetchMock,
}));

const { getProxyPoolById } = await import("@/models");
const { getSettings, getProxyPools } = await import("@/lib/localDb");
const { resolveProviderProxyOptions } = await import("../../src/lib/network/connectionProxy.js");
const { fetchPublic } = await import("../../src/shared/utils/ssrfGuard.js");
const { handleSearchCore } = await import("../../open-sse/handlers/search/index.js");
const { handleFetchCore } = await import("../../open-sse/handlers/fetch/index.js");
const { default: tavily } = await import("../../open-sse/providers/registry/tavily.js");

const noOpLog = { info() {}, warn() {}, error() {}, debug() {} };

const PROXY_OPTIONS = {
  source: "pool",
  proxyPoolId: "pool-1",
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://127.0.0.1:7890",
  connectionNoProxy: "",
  vercelRelayUrl: "",
  strictProxy: false,
};

function pool(id, overrides = {}) {
  return {
    id,
    name: id,
    isActive: true,
    type: "http",
    proxyUrl: `http://127.0.0.1:${7890 + Number(id.replace(/\D/g, "")) || 7890}`,
    noProxy: "",
    strictProxy: false,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  getSettings.mockResolvedValue({ providerStrategies: {} });
  getProxyPools.mockResolvedValue([]);
  getProxyPoolById.mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Resolver ────────────────────────────────────────────────────────────

describe("resolveProviderProxyOptions", () => {
  it("returns disabled options when the provider has no strategy override", async () => {
    const resolved = await resolveProviderProxyOptions("tavily");

    expect(resolved).toEqual({
      source: "none",
      proxyPoolId: null,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    });
    expect(getProxyPools).not.toHaveBeenCalled();
    expect(getProxyPoolById).not.toHaveBeenCalled();
  });

  it("resolves the pinned pool from providerStrategies[providerId].proxyPoolId", async () => {
    const pinned = pool("1", { noProxy: "localhost" });
    getSettings.mockResolvedValue({
      providerStrategies: { tavily: { proxyPoolId: "1" } },
    });
    getProxyPoolById.mockResolvedValue(pinned);

    const resolved = await resolveProviderProxyOptions("tavily");

    expect(getProxyPoolById).toHaveBeenCalledWith("1");
    expect(getProxyPools).not.toHaveBeenCalled();
    expect(resolved).toEqual({
      source: "pool",
      proxyPoolId: "1",
      connectionProxyEnabled: true,
      connectionProxyUrl: pinned.proxyUrl,
      connectionNoProxy: "localhost",
      vercelRelayUrl: "",
      strictProxy: false,
    });
  });

  it("maps relay pools onto vercelRelayUrl", async () => {
    getSettings.mockResolvedValue({
      providerStrategies: { tavily: { proxyPoolId: "relay" } },
    });
    getProxyPoolById.mockResolvedValue(
      pool("relay", { type: "vercel", proxyUrl: "https://relay.example.test" }),
    );

    const resolved = await resolveProviderProxyOptions("tavily");

    expect(resolved.source).toBe("vercel");
    expect(resolved.vercelRelayUrl).toBe("https://relay.example.test");
    expect(resolved.connectionProxyEnabled).toBe(false);
  });

  it("degrades to disabled options when settings cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    getSettings.mockRejectedValue(new Error("settings store unavailable"));

    const resolved = await resolveProviderProxyOptions("tavily");

    expect(resolved).toEqual({
      source: "none",
      proxyPoolId: null,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    });
    expect(console.error).toHaveBeenCalled();
  });

  it("rotates round-robin across active pools that carry a proxyUrl", async () => {
    getSettings.mockResolvedValue({
      providerStrategies: { "rr-provider": { rotateStrategy: "round-robin" } },
    });
    getProxyPools.mockResolvedValue([
      pool("11"),
      pool("12"),
      pool("13", { proxyUrl: "" }),
    ]);
    getProxyPoolById.mockImplementation(async (id) => pool(id));

    const first = await resolveProviderProxyOptions("rr-provider");
    const second = await resolveProviderProxyOptions("rr-provider");
    const third = await resolveProviderProxyOptions("rr-provider");

    expect(getProxyPools).toHaveBeenCalledWith({ isActive: true });
    expect([first.proxyPoolId, second.proxyPoolId, third.proxyPoolId]).toEqual([
      "11",
      "12",
      "11",
    ]);
  });

  it("picks among active pools with a proxyUrl for random rotation", async () => {
    getSettings.mockResolvedValue({
      providerStrategies: { "rand-provider": { rotateStrategy: "random" } },
    });
    getProxyPools.mockResolvedValue([pool("21"), pool("22"), pool("23", { proxyUrl: "" })]);
    getProxyPoolById.mockImplementation(async (id) => pool(id));
    vi.spyOn(Math, "random").mockReturnValue(0.5);

    const resolved = await resolveProviderProxyOptions("rand-provider");

    expect(["21", "22"]).toContain(resolved.proxyPoolId);
    expect(resolved.proxyPoolId).not.toBe("23");
  });
});

// ── fetchPublic ─────────────────────────────────────────────────────────

describe("fetchPublic with proxyOptions", () => {
  it("routes each hop through proxyAwareFetch with the provided proxyOptions", async () => {
    proxyFetchMock.mockResolvedValue(jsonResponse({ ok: true }));

    const res = await fetchPublic(
      "https://api.example.com/search",
      { method: "GET" },
      { proxyOptions: PROXY_OPTIONS },
    );

    expect(res.status).toBe(200);
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    const [url, init, passedOptions] = proxyFetchMock.mock.calls[0];
    expect(url).toBe("https://api.example.com/search");
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(passedOptions).toBe(PROXY_OPTIONS);
  });

  it("still rejects a redirect to an internal host before the second hop", async () => {
    proxyFetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1:22/" } }),
    );

    await expect(
      fetchPublic("https://api.example.com/search", {}, { proxyOptions: PROXY_OPTIONS }),
    ).rejects.toThrow(/Blocked URL/);
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the global fetch path when proxyOptions is absent", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchPublic("https://api.example.com/search", { method: "GET" });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });
});

// ── Search core ─────────────────────────────────────────────────────────

describe("handleSearchCore proxy routing", () => {
  const searchBody = () => ({ query: "latest release" });

  it("routes keyless search through proxyAwareFetch when proxyOptions is provided", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("global fetch must not be used with proxyOptions");
    });
    vi.stubGlobal("fetch", fetchMock);
    proxyFetchMock.mockResolvedValue(
      jsonResponse({ results: [{ title: "T", url: "https://example.com/a", content: "snippet", score: 1 }] }),
    );

    const result = await handleSearchCore({
      body: searchBody(),
      provider: { id: "tavily" },
      providerConfig: tavily.searchConfig,
      credentials: null,
      keyless: true,
      proxyOptions: PROXY_OPTIONS,
      log: noOpLog,
    });

    expect(result.success, result.error).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    const [url, init, passedOptions] = proxyFetchMock.mock.calls[0];
    expect(url).toBe("https://api.tavily.com/search");
    expect(init.headers["X-Tavily-Access-Mode"]).toBe("keyless");
    expect(passedOptions).toBe(PROXY_OPTIONS);
  });

  it("keeps the global fetch path when proxyOptions is absent", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ results: [{ title: "T", url: "https://example.com/a", content: "snippet", score: 1 }] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSearchCore({
      body: searchBody(),
      provider: { id: "tavily" },
      providerConfig: tavily.searchConfig,
      credentials: null,
      keyless: true,
      log: noOpLog,
    });

    expect(result.success, result.error).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });
});

// ── Fetch core ──────────────────────────────────────────────────────────

describe("handleFetchCore proxy routing", () => {
  const target = "https://example.com/a";

  it("routes keyless fetch through proxyAwareFetch when proxyOptions is provided", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("global fetch must not be used with proxyOptions");
    });
    vi.stubGlobal("fetch", fetchMock);
    proxyFetchMock.mockResolvedValue(jsonResponse({ results: [{ raw_content: "# Hello" }] }));

    const result = await handleFetchCore({
      url: target,
      provider: "tavily",
      providerConfig: tavily.fetchConfig,
      credentials: null,
      keyless: true,
      proxyOptions: PROXY_OPTIONS,
      log: noOpLog,
    });

    expect(result.success, result.error).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(proxyFetchMock).toHaveBeenCalledTimes(1);
    const [url, init, passedOptions] = proxyFetchMock.mock.calls[0];
    expect(url).toBe("https://api.tavily.com/extract");
    expect(init.headers["X-Tavily-Access-Mode"]).toBe("keyless");
    expect(passedOptions).toBe(PROXY_OPTIONS);
  });

  it("keeps the global fetch path when proxyOptions is absent", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ results: [{ raw_content: "# Hello" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleFetchCore({
      url: target,
      provider: "tavily",
      providerConfig: tavily.fetchConfig,
      credentials: null,
      keyless: true,
      log: noOpLog,
    });

    expect(result.success, result.error).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(proxyFetchMock).not.toHaveBeenCalled();
  });
});
