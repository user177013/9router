import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Pure, real modules — exercised directly (no mocks).
import REGISTRY from "open-sse/providers/registry/index.js";
import { buildSearchRequest } from "open-sse/handlers/search/callers.js";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import {
  normalizeKeylessMode,
  resolveKeylessPolicy,
  shouldFallbackToKeyless,
} from "@/sse/services/keylessPolicy.js";
import {
  buildModelGroups,
  collectModelValues,
  KEYLESS_PROVIDER_IDS,
} from "@/shared/utils/selectableModels.js";

// The orchestration handlers and the /v1/models route resolve their open-sse
// cores through the mocks below, so assert on the (mocked) core call args rather
// than on real upstream traffic. The cores themselves are fetched back as the
// real implementation via vi.importActual for the builder/cost suites.
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(),
  clearAccountError: vi.fn(),
  extractApiKey: vi.fn(() => null),
  isValidApiKey: vi.fn(),
  getSettings: vi.fn(),
  getCombos: vi.fn(),
  getProviderConnections: vi.fn(),
  getCustomModels: vi.fn(),
  getModelAliases: vi.fn(),
  handleFetchCore: vi.fn(),
  handleSearchCore: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  updateProviderCredentials: vi.fn(),
  getDisabledModels: vi.fn(),
  assertPublicUrlResolved: vi.fn(),
  fetchPublic: vi.fn(),
}));

vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: mocks.clearAccountError,
  extractApiKey: mocks.extractApiKey,
  isValidApiKey: mocks.isValidApiKey,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getCombos: mocks.getCombos,
  getProviderConnections: mocks.getProviderConnections,
  getCustomModels: mocks.getCustomModels,
  getModelAliases: mocks.getModelAliases,
}));

vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: mocks.getDisabledModels,
}));

vi.mock("open-sse/handlers/search/index.js", () => ({
  handleSearchCore: mocks.handleSearchCore,
}));

vi.mock("open-sse/handlers/fetch/index.js", () => ({
  handleFetchCore: mocks.handleFetchCore,
}));

vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: mocks.checkAndRefreshToken,
  updateProviderCredentials: mocks.updateProviderCredentials,
}));

vi.mock("@/sse/utils/logger.js", () => ({
  request: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  maskKey: vi.fn(() => "masked"),
}));

vi.mock("@/shared/utils/ssrfGuard.js", () => ({
  assertPublicUrlResolved: mocks.assertPublicUrlResolved,
  assertPublicUrl: vi.fn(),
  // The real search core calls this to reach the provider; delegate to the
  // (per-test) stubbed global fetch so the real logic still runs offline.
  fetchPublic: mocks.fetchPublic,
}));

import { handleSearch } from "@/sse/handlers/search.js";
import { handleFetch } from "@/sse/handlers/fetch.js";
import { buildModelsList, resetOpencodeModelsCache } from "@/app/api/v1/models/route.js";

const tavily = REGISTRY.find((entry) => entry.id === "tavily");
const KEYLESS_DESCRIPTOR = { header: "X-Tavily-Access-Mode", value: "keyless" };
const noOpLog = { info() {}, warn() {}, error() {}, debug() {} };

// Real cores, pulled in per-suite so the vi.mock above does not shadow them.
async function realSearchCore() {
  return (await vi.importActual("open-sse/handlers/search/index.js")).handleSearchCore;
}
async function realFetchCore() {
  return (await vi.importActual("open-sse/handlers/fetch/index.js")).handleFetchCore;
}

function searchRequest(overrides = {}) {
  return new Request("http://localhost/v1/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "tavily", query: "x", ...overrides }),
  });
}

function fetchRequest(overrides = {}) {
  return new Request("http://localhost/v1/web/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "tavily", url: "https://example.com/a", ...overrides }),
  });
}

function jsonResp(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

const cred = (psd = {}) => ({
  apiKey: "tvly-x",
  connectionId: "c1",
  connectionName: "Tavily",
  providerSpecificData: psd,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.extractApiKey.mockReturnValue(null);
  mocks.getSettings.mockResolvedValue({ requireApiKey: false });
  mocks.getCombos.mockResolvedValue([]);
  mocks.getProviderConnections.mockResolvedValue([]);
  mocks.getCustomModels.mockResolvedValue([]);
  mocks.getModelAliases.mockResolvedValue({});
  mocks.getDisabledModels.mockResolvedValue({});
  mocks.assertPublicUrlResolved.mockResolvedValue(undefined);
  mocks.checkAndRefreshToken.mockImplementation(async (_p, c) => c);
  mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  mocks.clearAccountError.mockResolvedValue(undefined);
  // Delegate the SSRF-guarded fetch used by the real search core to the
  // (per-test) stubbed global fetch so upstream calls stay offline.
  mocks.fetchPublic.mockImplementation((url, init) => globalThis.fetch(url, init));
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetOpencodeModelsCache();
});

// ── Registry / config ───────────────────────────────────────────────────

describe("Tavily keyless: registry/config", () => {
  it("carries the keyless descriptor on both search and fetch configs", () => {
    expect(tavily.searchConfig.keyless).toEqual(KEYLESS_DESCRIPTOR);
    expect(tavily.fetchConfig.keyless).toEqual(KEYLESS_DESCRIPTOR);
    expect(AI_PROVIDERS.tavily.keyless).toBe(true);
  });
});

// ── Search request builder ──────────────────────────────────────────────

describe("Tavily keyless: search request builder", () => {
  const params = (extra = {}) => ({
    query: "test",
    maxResults: 5,
    searchType: "web",
    ...extra,
  });

  it("sends the keyless header and no Authorization with no credential", () => {
    const { url, init } = buildSearchRequest({ id: "tavily", ...tavily.searchConfig }, params({ keyless: true }));
    expect(url).toBe("https://api.tavily.com/search");
    expect(init.headers["X-Tavily-Access-Mode"]).toBe("keyless");
    expect(init.headers.Authorization).toBeUndefined();
  });

  it("sends Bearer and no keyless header when a key is present", () => {
    const { init } = buildSearchRequest({ id: "tavily", ...tavily.searchConfig }, params({ token: "tvly-x" }));
    expect(init.headers.Authorization).toBe("Bearer tvly-x");
    expect(init.headers["X-Tavily-Access-Mode"]).toBeUndefined();
  });

  it("prefers the keyless header over a present key when forced", () => {
    const { init } = buildSearchRequest({ id: "tavily", ...tavily.searchConfig }, params({ token: "tvly-x", keyless: true }));
    expect(init.headers["X-Tavily-Access-Mode"]).toBe("keyless");
    expect(init.headers.Authorization).toBeUndefined();
  });

  it("still 401s when keyless is forced off and no key exists", async () => {
    const handleSearchCore = await realSearchCore();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected"); }));

    const result = await handleSearchCore({
      body: { query: "x" },
      provider: { id: "tavily" },
      providerConfig: tavily.searchConfig,
      credentials: null,
      keyless: false,
      log: noOpLog,
    });

    expect(result).toMatchObject({ success: false, status: 401 });
  });

  it("leaves non-keyless providers unchanged (no descriptor, no token -> 401)", async () => {
    const handleSearchCore = await realSearchCore();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected"); }));
    const noKeylessConfig = {
      id: "fake",
      baseUrl: "https://fake.example/search",
      method: "POST",
      authType: "apikey",
      costPerQuery: 0.01,
    };

    const result = await handleSearchCore({
      body: { query: "x" },
      provider: { id: "fake" },
      providerConfig: noKeylessConfig,
      credentials: null,
      log: noOpLog,
    });

    expect(result).toMatchObject({ success: false, status: 401 });
  });
});

// ── Search usage cost ───────────────────────────────────────────────────

describe("Tavily keyless: search usage cost", () => {
  const tavilySearchSuccess = () =>
    jsonResp(200, {
      results: [{ title: "T", url: "https://example.com/a", content: "snippet", score: 1 }],
    });

  it("reports zero cost for a keyless success", async () => {
    const handleSearchCore = await realSearchCore();
    vi.stubGlobal("fetch", vi.fn(async () => tavilySearchSuccess()));

    const result = await handleSearchCore({
      body: { query: "x" },
      provider: { id: "tavily" },
      providerConfig: tavily.searchConfig,
      credentials: null,
      keyless: true,
      log: noOpLog,
    });

    expect(result.success).toBe(true);
    expect(result.data.usage.search_cost_usd).toBe(0);
  });

  it("reports the configured per-query cost for a keyed success", async () => {
    const handleSearchCore = await realSearchCore();
    vi.stubGlobal("fetch", vi.fn(async () => tavilySearchSuccess()));

    const result = await handleSearchCore({
      body: { query: "x" },
      provider: { id: "tavily" },
      providerConfig: tavily.searchConfig,
      credentials: { apiKey: "tvly-x" },
      log: noOpLog,
    });

    expect(result.success).toBe(true);
    expect(result.data.usage.search_cost_usd).toBe(tavily.searchConfig.costPerQuery);
  });
});

// ── Fetch core ──────────────────────────────────────────────────────────

describe("Tavily keyless: fetch core", () => {
  const tavilyFetchSuccess = () => jsonResp(200, { results: [{ raw_content: "# Hello" }] });

  it("sends the keyless header and no authorization without credentials", async () => {
    const handleFetchCore = await realFetchCore();
    const fetchMock = vi.fn(async () => tavilyFetchSuccess());
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleFetchCore({
      url: "https://example.com/a",
      provider: "tavily",
      providerConfig: tavily.fetchConfig,
      credentials: null,
      log: noOpLog,
    });

    expect(result.success).toBe(true);
    const [endpoint, init] = fetchMock.mock.calls[0];
    expect(endpoint).toBe("https://api.tavily.com/extract");
    expect(init.headers["X-Tavily-Access-Mode"]).toBe("keyless");
    expect(init.headers.authorization).toBeUndefined();
  });

  it("sends Bearer and no keyless header when an apiKey is present", async () => {
    const handleFetchCore = await realFetchCore();
    const fetchMock = vi.fn(async () => tavilyFetchSuccess());
    vi.stubGlobal("fetch", fetchMock);

    await handleFetchCore({
      url: "https://example.com/a",
      provider: "tavily",
      providerConfig: tavily.fetchConfig,
      credentials: { apiKey: "tvly-x" },
      log: noOpLog,
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.authorization).toBe("Bearer tvly-x");
    expect(init.headers["X-Tavily-Access-Mode"]).toBeUndefined();
  });

  it("prefers the keyless header over a present key when forced", async () => {
    const handleFetchCore = await realFetchCore();
    const fetchMock = vi.fn(async () => tavilyFetchSuccess());
    vi.stubGlobal("fetch", fetchMock);

    await handleFetchCore({
      url: "https://example.com/a",
      provider: "tavily",
      providerConfig: tavily.fetchConfig,
      credentials: { apiKey: "tvly-x" },
      keyless: true,
      log: noOpLog,
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers["X-Tavily-Access-Mode"]).toBe("keyless");
    expect(init.headers.authorization).toBeUndefined();
  });

  it("reports zero fetch cost for a keyless success", async () => {
    const handleFetchCore = await realFetchCore();
    vi.stubGlobal("fetch", vi.fn(async () => tavilyFetchSuccess()));

    const result = await handleFetchCore({
      url: "https://example.com/a",
      provider: "tavily",
      providerConfig: tavily.fetchConfig,
      credentials: null,
      keyless: true,
      log: noOpLog,
    });

    expect(result.success).toBe(true);
    expect(result.data.content.text).toBe("# Hello");
    expect(result.data.usage.fetch_cost_usd).toBe(0);
  });
});

// ── Policy helpers ──────────────────────────────────────────────────────

describe("Tavily keyless: policy helpers", () => {
  it.each([
    ["PREFER", "prefer"],
    ["off", "off"],
    ["OFF", "off"],
    ["unknown", "auto"],
    ["", "auto"],
    [null, "auto"],
    [undefined, "auto"],
  ])("normalizes %p to %p", (input, expected) => {
    expect(normalizeKeylessMode(input)).toBe(expected);
  });

  it.each([
    [{ keylessSupported: false, hasCredentials: true, requestKeyless: undefined, connectionMode: "auto" }, "keyed-only"],
    [{ keylessSupported: true, hasCredentials: true, requestKeyless: true, connectionMode: "off" }, "keyless-only"],
    [{ keylessSupported: true, hasCredentials: false, requestKeyless: true, connectionMode: "auto" }, "keyless-only"],
    [{ keylessSupported: true, hasCredentials: true, requestKeyless: false, connectionMode: "prefer" }, "keyed-only"],
    [{ keylessSupported: true, hasCredentials: true, requestKeyless: undefined, connectionMode: "off" }, "keyed-only"],
    [{ keylessSupported: true, hasCredentials: false, requestKeyless: undefined, connectionMode: "auto" }, "keyless-only"],
    [{ keylessSupported: true, hasCredentials: true, requestKeyless: undefined, connectionMode: "prefer" }, "keyless-first"],
    [{ keylessSupported: true, hasCredentials: true, requestKeyless: undefined, connectionMode: "auto" }, "keyed-first"],
  ])("resolveKeylessPolicy(%p) -> %p", (options, expected) => {
    expect(resolveKeylessPolicy(options)).toBe(expected);
  });

  it.each([429, 432, 433, "429", "432", "433"])(
    "shouldFallbackToKeyless(%p) -> true",
    (status) => {
      expect(shouldFallbackToKeyless(status)).toBe(true);
    },
  );

  it.each([400, 401, 403, 404, 500, undefined])(
    "shouldFallbackToKeyless(%p) -> false",
    (status) => {
      expect(shouldFallbackToKeyless(status)).toBe(false);
    },
  );
});

// ── SSE search orchestration ────────────────────────────────────────────

describe("Tavily keyless: SSE search orchestration", () => {
  const keyedCall = () => mocks.handleSearchCore.mock.calls.find((c) => c[0].credentials != null);
  const keylessCall = () => mocks.handleSearchCore.mock.calls.find((c) => c[0].credentials == null);

  it("attempts keyless when there are no credentials", async () => {
    mocks.getProviderCredentials.mockResolvedValue(undefined);
    const resp = jsonResp(200, { results: [] });
    mocks.handleSearchCore.mockResolvedValue({ success: true, data: { results: [] }, response: resp });

    const response = await handleSearch(searchRequest());

    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleSearchCore.mock.calls[0][0].credentials).toBeNull();
    expect(mocks.handleSearchCore.mock.calls[0][0].keyless).toBe(true);
    expect(response).toBe(resp);
  });

  it("skips credential lookup when keyless is forced on", async () => {
    const resp = jsonResp(200, { results: [] });
    mocks.handleSearchCore.mockResolvedValue({ success: true, data: { results: [] }, response: resp });

    const response = await handleSearch(searchRequest({ provider_options: { keyless: true } }));

    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleSearchCore.mock.calls[0][0].credentials).toBeNull();
    expect(mocks.handleSearchCore.mock.calls[0][0].keyless).toBe(true);
    expect(response).toBe(resp);
  });

  it("stays keyed when keyless is forced off", async () => {
    mocks.getProviderCredentials.mockResolvedValue(cred());
    const resp = jsonResp(200, { results: [] });
    mocks.handleSearchCore.mockResolvedValue({ success: true, data: { results: [] }, response: resp });

    await handleSearch(searchRequest({ provider_options: { keyless: false } }));

    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(1);
    expect(keyedCall()[0].keyless).toBeUndefined();
    expect(keylessCall()).toBeUndefined();
  });

  it.each([432, 433])(
    "retries keyless after a keyed %i (plan/PAYG exhaustion)",
    async (status) => {
      mocks.getProviderCredentials.mockResolvedValue(cred());
      const keyedFail = jsonResp(status, { error: { message: "x", code: status } });
      const keylessResp = jsonResp(200, { results: [] });
      mocks.handleSearchCore
        .mockResolvedValueOnce({ success: false, status, error: `tavily returned ${status}`, response: keyedFail })
        .mockResolvedValue({ success: true, data: { results: [] }, response: keylessResp });

      const response = await handleSearch(searchRequest());

      expect(mocks.handleSearchCore).toHaveBeenCalledTimes(2);
      expect(keyedCall()[0].credentials).toMatchObject({ connectionId: "c1" });
      expect(keylessCall()[0].keyless).toBe(true);
      expect(keylessCall()[0].credentials).toBeNull();
      expect(response).toBe(keylessResp);
    },
  );

  it("does not retry keyless after a keyed 401", async () => {
    mocks.getProviderCredentials.mockResolvedValue(cred());
    const resp = jsonResp(401, { error: { message: "x", code: 401 } });
    mocks.handleSearchCore.mockResolvedValue({ success: false, status: 401, error: "tavily returned 401", response: resp });

    const response = await handleSearch(searchRequest());

    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(1);
    expect(keylessCall()).toBeUndefined();
    expect(response).toBe(resp);
  });

  it("never goes keyless when the connection disables it", async () => {
    mocks.getProviderCredentials.mockResolvedValue(cred({ keylessMode: "off" }));
    const resp = jsonResp(432, { error: { message: "x", code: 432 } });
    mocks.handleSearchCore.mockResolvedValue({ success: false, status: 432, error: "tavily returned 432", response: resp });

    const response = await handleSearch(searchRequest());

    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(1);
    expect(keylessCall()).toBeUndefined();
    expect(response).toBe(resp);
  });

  it("tries keyless first when the connection prefers it, then keyed on failure", async () => {
    mocks.getProviderCredentials.mockResolvedValue(cred({ keylessMode: "prefer" }));
    const keylessFail = jsonResp(502, { error: { message: "x", code: 502 } });
    const keyedResp = jsonResp(200, { results: [] });
    mocks.handleSearchCore
      .mockResolvedValueOnce({ success: false, status: 502, error: "keyless down", response: keylessFail })
      .mockResolvedValue({ success: true, data: { results: [] }, response: keyedResp });

    const response = await handleSearch(searchRequest());

    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(2);
    expect(mocks.handleSearchCore.mock.calls[0][0].keyless).toBe(true);
    expect(mocks.handleSearchCore.mock.calls[0][0].credentials).toBeNull();
    expect(mocks.handleSearchCore.mock.calls[1][0].credentials).toMatchObject({ connectionId: "c1" });
    expect(mocks.handleSearchCore.mock.calls[1][0].keyless).toBeUndefined();
    expect(response).toBe(keyedResp);
  });

  it("attempts keyless when every account is rate-limited and surfaces its success", async () => {
    mocks.getProviderCredentials.mockResolvedValue({
      allRateLimited: true,
      lastError: "quota",
      lastErrorCode: 429,
      retryAfterHuman: "1m",
      providerSpecificData: {},
    });
    const resp = jsonResp(200, { results: [] });
    mocks.handleSearchCore.mockResolvedValue({ success: true, data: { results: [] }, response: resp });

    const response = await handleSearch(searchRequest());

    expect(mocks.handleSearchCore).toHaveBeenCalledTimes(1);
    expect(keylessCall()[0].keyless).toBe(true);
    expect(keylessCall()[0].credentials).toBeNull();
    expect(response).toBe(resp);
  });
});

// ── SSE fetch orchestration ─────────────────────────────────────────────

describe("Tavily keyless: SSE fetch orchestration", () => {
  const data = { provider: "tavily", content: { text: "ok" } };

  it("attempts keyless when there are no credentials", async () => {
    mocks.getProviderCredentials.mockResolvedValue(undefined);
    mocks.handleFetchCore.mockResolvedValue({ success: true, data });

    const response = await handleFetch(fetchRequest());

    expect(mocks.handleFetchCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleFetchCore.mock.calls[0][0].keyless).toBe(true);
    expect(mocks.handleFetchCore.mock.calls[0][0].credentials).toBeNull();
    expect(response.status).toBe(200);
  });

  it("forces keyless without a credential lookup when requested", async () => {
    mocks.handleFetchCore.mockResolvedValue({ success: true, data });

    const response = await handleFetch(fetchRequest({ provider_options: { keyless: true } }));

    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
    expect(mocks.handleFetchCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleFetchCore.mock.calls[0][0].keyless).toBe(true);
    expect(response.status).toBe(200);
  });

  it("retries keyless after a keyed 432", async () => {
    mocks.getProviderCredentials.mockResolvedValue(cred());
    mocks.handleFetchCore
      .mockResolvedValueOnce({ success: false, status: 432, error: "plan limit" })
      .mockResolvedValue({ success: true, data });

    const response = await handleFetch(fetchRequest());

    expect(mocks.handleFetchCore).toHaveBeenCalledTimes(2);
    expect(mocks.handleFetchCore.mock.calls[0][0].credentials).toMatchObject({ connectionId: "c1" });
    expect(mocks.handleFetchCore.mock.calls[1][0].keyless).toBe(true);
    expect(response.status).toBe(200);
  });

  it("does not retry keyless when the connection disables it", async () => {
    mocks.getProviderCredentials.mockResolvedValue(cred({ keylessMode: "off" }));
    mocks.handleFetchCore.mockResolvedValue({ success: false, status: 432, error: "plan limit" });

    const response = await handleFetch(fetchRequest());

    expect(mocks.handleFetchCore).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(432);
  });
});

// ── Picker and /v1/models exposure ──────────────────────────────────────

describe("Tavily keyless: picker and /v1/models exposure", () => {
  it("offers tavily to the web-search picker with no connection", () => {
    const groups = buildModelGroups({ kindFilter: "webSearch", connections: [] });
    expect(groups.tavily).toBeDefined();
    expect(collectModelValues(groups)).toContain("tavily");
  });

  it("does not offer tavily to the LLM picker", () => {
    const groups = buildModelGroups({ kindFilter: "llm", connections: [] });
    expect(groups.tavily).toBeUndefined();
  });

  it("lists only keyless (non-hidden) providers in KEYLESS_PROVIDER_IDS", () => {
    expect(KEYLESS_PROVIDER_IDS).toContain("tavily");
    for (const id of KEYLESS_PROVIDER_IDS) {
      expect(AI_PROVIDERS[id].keyless).toBe(true);
      expect(AI_PROVIDERS[id].hidden).not.toBe(true);
    }
  });

  it("exposes tavily/search for webSearch but never tavily for llm", async () => {
    const webModels = await buildModelsList(["webSearch"]);
    expect(
      webModels.some((m) => m.owned_by === "tavily" && m.id.endsWith("/search")),
    ).toBe(true);

    vi.stubGlobal("fetch", vi.fn(async () =>
      jsonResp(200, { models: [{ id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free" }] })));
    const llmModels = await buildModelsList(["llm"]);
    expect(llmModels.some((m) => m.owned_by === "tavily")).toBe(false);
  });
});
