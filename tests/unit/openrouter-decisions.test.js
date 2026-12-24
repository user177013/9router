import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => []),
  getSettings: vi.fn(async () => ({})),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/models", () => ({}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn(async () => ({})) }));

const { discoverConnectionModels } = await import("../../src/lib/modelCatalog/discovery.js");
const { readModelMetadata, getLiveModelCatalog } = await import("../../open-sse/services/providerModelCatalog.js");
const { PROVIDER_MEDIA } = await import("../../open-sse/providers/index.js");
const { PROVIDER_MODELS } = await import("../../open-sse/config/providerModels.js");

const MODELS_URL = "https://openrouter.ai/api/v1/models";
const DECISIONS_URL = "https://openrouter.ai/api/v1/models?output_modalities=decisions";

const connection = {
  id: "conn-1",
  provider: "openrouter",
  apiKey: "sk-or-test",
  isActive: true,
  providerSpecificData: {},
};

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("OpenRouter decisions discovery", () => {
  it("merges the decisions listing into the chat listing and marks its rows as systemone", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url === MODELS_URL) {
        return jsonResponse({ data: [
          { id: "openai/gpt-5", name: "GPT-5", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
        ] });
      }
      if (url === DECISIONS_URL) {
        return jsonResponse({ data: [
          { id: "typesafe/jev-1.13", name: "TypeSafe: Jev 1.13", context_length: 262144,
            architecture: { input_modalities: ["text", "image"], output_modalities: ["decisions"] } },
        ] });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const { models } = await discoverConnectionModels(connection);

    expect(fetchMock).toHaveBeenCalledWith(DECISIONS_URL, expect.anything());
    expect(models.map((m) => m.id)).toEqual(expect.arrayContaining(["openai/gpt-5", "typesafe/jev-1.13"]));
    const jev = models.find((m) => m.id === "typesafe/jev-1.13");
    expect(jev.kind).toBe("systemone");
    expect(jev.contextLength).toBe(262144);
    // Chat rows keep no kind so pickers keep treating them as LLMs.
    expect(models.find((m) => m.id === "openai/gpt-5").kind).toBeUndefined();
  });

  it("still returns chat models when the decisions listing fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url === MODELS_URL) return jsonResponse({ data: [{ id: "openai/gpt-5", name: "GPT-5" }] });
      throw new Error("decisions endpoint down");
    }));

    const { models } = await discoverConnectionModels(connection);

    expect(models.map((m) => m.id)).toEqual(["openai/gpt-5"]);
  });

  it("reports the chat listing failure as before", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url === MODELS_URL) return { ok: false, status: 503, json: async () => ({}) };
      return jsonResponse({ data: [] });
    }));

    const result = await discoverConnectionModels(connection);

    expect(result).toEqual({ error: "Failed to fetch models: 503", status: 503 });
  });
});

describe("decisions output modality", () => {
  it("classifies a row with a decisions output as systemone and not chat", () => {
    const meta = readModelMetadata({
      id: "cloudflare/clef-2",
      architecture: { input_modalities: ["text"], output_modalities: ["decisions"] },
    });
    expect(meta.kind).toBe("systemone");
    expect(meta.isChat).toBe(false);
  });

  it("leaves plain chat rows untyped", () => {
    const meta = readModelMetadata({
      id: "openai/gpt-5",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    });
    expect(meta.kind).toBeUndefined();
    expect(meta.isChat).toBe(true);
  });

  it("reads both OpenRouter listings into the live catalog", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url === MODELS_URL) {
        return jsonResponse({ data: [
          { id: "openai/gpt-5", name: "GPT-5", architecture: { output_modalities: ["text"] } },
        ] });
      }
      if (url === DECISIONS_URL) {
        return jsonResponse({ data: [
          { id: "google/gemini-decision-2", name: "Gemini Decision 2",
            architecture: { input_modalities: ["text"], output_modalities: ["decisions"] } },
        ] });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const catalog = await getLiveModelCatalog("openrouter", { apiKey: "sk-or-test" });

    expect(catalog.get("openai/gpt-5")).toBeTruthy();
    expect(catalog.get("google/gemini-decision-2")?.kind).toBe("systemone");
  });
});

describe("OpenRouter registry decisions wiring", () => {
  it("targets the canonical /api/v1/decisions endpoint", () => {
    const cfg = PROVIDER_MEDIA.openrouter.systemoneConfig;
    expect(cfg.baseUrl).toBe("https://openrouter.ai/api/v1/decisions");
    expect(cfg.path).toBe("/api/v1/decisions");
  });

  it("seeds decision models beyond Jev 1.13", () => {
    const decisions = PROVIDER_MODELS.openrouter.filter((m) => m.kind === "systemone").map((m) => m.id);
    expect(decisions).toContain("typesafe/jev-1.13");
    expect(decisions.length).toBeGreaterThan(1);
  });
});
