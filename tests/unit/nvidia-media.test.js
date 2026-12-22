// NVIDIA NIM media-provider wiring: registry kinds/models + image adapter +
// STT per-model NVCF dispatch + System One pass-through.
//
// Uses node:test with relative imports (no vitest/alias dependency) so it runs
// with `node --test tests/unit/nvidia-media.test.js`.
import test from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import nvidiaConfig from "../../open-sse/providers/registry/nvidia.js";
import { PROVIDER_MEDIA } from "../../open-sse/providers/index.js";
import nvidiaImageAdapter from "../../open-sse/handlers/imageProviders/nvidia.js";
import { handleSttCore } from "../../open-sse/handlers/sttCore.js";
import { handleSystemoneCore, validateSystemonePayload } from "../../open-sse/handlers/systemoneCore.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { parseModel } from "../../open-sse/services/model.js";
import { getModelUpstreamId, getModelType } from "../../open-sse/config/providerModels.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const NVCF_SUFFIX = ".invocation.api.nvcf.nvidia.com/v1/audio/transcriptions";

async function withFetchStub(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return handler(url, opts);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ── registry ────────────────────────────────────────────────────────────────

test("NVIDIA advertises stt, image, imageToText and systemone in serviceKinds", () => {
  for (const kind of ["llm", "tts", "embedding", "stt", "image", "imageToText", "systemone"]) {
    assert.equal(nvidiaConfig.serviceKinds.includes(kind), true, `missing serviceKind ${kind}`);
  }
  const media = PROVIDER_MEDIA.nvidia;
  assert.deepEqual(media.serviceKinds, nvidiaConfig.serviceKinds);
  assert.equal(media.imageConfig?.baseUrl, "https://ai.api.nvidia.com/v1/genai");
  assert.equal(media.sttConfig?.format, "nvidia-asr");
  assert.equal(media.sttConfig?.authType, "apikey");
  assert.equal(media.sttConfig?.authHeader, "bearer");
  assert.equal(media.systemoneConfig?.baseUrl, "https://integrate.api.nvidia.com/v1/systemone");
});

test("NVIDIA registry lists both live preview image models without edit capability", () => {
  const ids = nvidiaConfig.models.filter((m) => m.kind === "image").map((m) => m.id);
  assert.deepEqual(ids.sort(), [
    "black-forest-labs/flux-3-image-klein",
    "black-forest-labs/flux.2-klein-4b",
  ]);
  for (const id of ids) {
    const model = nvidiaConfig.models.find((m) => m.id === id);
    assert.deepEqual(model.params, ["size"]);
    assert.equal(model.capabilities?.includes("edit") ?? false, false);
  }
});

test("NVIDIA STT models carry a per-model NVCF URL and default locale", () => {
  const sttModels = nvidiaConfig.models.filter((m) => m.kind === "stt");
  assert.equal(sttModels.length, 10);
  const seen = new Set();
  for (const model of sttModels) {
    assert.equal(seen.has(model.id), false, `duplicate model id ${model.id}`);
    seen.add(model.id);
    assert.deepEqual(model.params, ["language"], `${model.id} must declare language`);
    assert.match(model.defaultLanguage, /^[a-z]{2}-[A-Z]{2}$/, `${model.id} defaultLanguage`);
    assert.equal(typeof model.sttUrl, "string");
    assert.equal(model.sttUrl.endsWith(NVCF_SUFFIX), true, `${model.id} sttUrl host`);
  }
  const parakeet = sttModels.find((m) => m.id === "nvidia/parakeet-ctc-1.1b-asr");
  assert.ok(parakeet, "existing parakeet id must be kept");
  assert.equal(parakeet.defaultLanguage, "en-US");
  assert.equal(nvidiaConfig.sttConfig.baseUrl, parakeet.sttUrl);
  assert.equal(sttModels.find((m) => m.id === "nvidia/parakeet-tdt-0.6b").defaultLanguage, "en-GB");
  assert.equal(sttModels.find((m) => m.id === "nvidia/parakeet-ctc-0.6b-zh-cn").defaultLanguage, "zh-CN");
});

test("NVIDIA System One model and config are registered", () => {
  const decision = nvidiaConfig.models.find((m) => m.kind === "systemone");
  assert.equal(decision?.id, "nemotron-3.5-decision-8b");
  // The Decision API expects the vendor-namespaced model in the body.
  assert.equal(decision?.upstreamModelId, "nvidia/nemotron-3.5-decision-8b");
  assert.equal(nvidiaConfig.systemoneConfig.baseUrl, "https://integrate.api.nvidia.com/v1/systemone");
});

test("NVIDIA media model ids resolve through parseModel to the registry entries", () => {
  // Image: registry id has no vendor prefix.
  const image = parseModel("nvidia/black-forest-labs/flux.2-klein-4b");
  assert.equal(image.provider, "nvidia");
  assert.equal(image.model, "black-forest-labs/flux.2-klein-4b");
  assert.equal(getModelType("nvidia", image.model), "image");

  // System One: unprefixed registry id, vendor namespace carried by upstreamModelId.
  const decision = parseModel("nvidia/nemotron-3.5-decision-8b");
  assert.equal(decision.model, "nemotron-3.5-decision-8b");
  assert.equal(getModelType("nvidia", decision.model), "systemone");
  assert.equal(getModelUpstreamId("nvidia", decision.model), "nvidia/nemotron-3.5-decision-8b");

  // STT: the UI double-prefixes the registry id (`nvidia/nvidia/parakeet-*`),
  // while /v1/models publishes the single-prefix form handled by sttCore's
  // candidate lookup.
  assert.equal(parseModel("nvidia/nvidia/parakeet-tdt-0.6b").model, "nvidia/parakeet-tdt-0.6b");
  assert.equal(parseModel("nvidia/parakeet-tdt-0.6b").model, "parakeet-tdt-0.6b");
});

test("NVIDIA registry has no duplicate model ids", () => {
  const ids = nvidiaConfig.models.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
});

// ── image adapter ───────────────────────────────────────────────────────────

const FLUX3 = "black-forest-labs/flux-3-image-klein";
const FLUX2 = "black-forest-labs/flux.2-klein-4b";

test("NVIDIA image adapter is registered and builds the GenAI URL", () => {
  // imageProviders/index.js pulls in web-cookie adapters that import `@/lib`,
  // which plain node cannot resolve, so registration is asserted on the source.
  const registrySource = readFileSync(
    join(REPO_ROOT, "open-sse", "handlers", "imageProviders", "index.js"),
    "utf8"
  );
  assert.match(registrySource, /import nvidia from "\.\/nvidia\.js";/);
  assert.match(registrySource, /^\s*nvidia,\s*$/m);
  assert.equal(
    nvidiaImageAdapter.buildUrl(FLUX3, { apiKey: "k" }),
    "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux-3-image-klein"
  );
  assert.equal(
    nvidiaImageAdapter.buildUrl(FLUX2, { providerSpecificData: { baseUrl: "http://localhost:9999/v1/genai/" } }),
    "http://localhost:9999/v1/genai/black-forest-labs/flux.2-klein-4b"
  );
  assert.throws(() => nvidiaImageAdapter.buildUrl("../x", {}), /invalid model ID/i);
  assert.throws(() => nvidiaImageAdapter.buildUrl("a//b", {}), /invalid model ID/i);
});

test("NVIDIA image adapter sends bearer auth and application/json", () => {
  const headers = nvidiaImageAdapter.buildHeaders({ apiKey: "nvapi-test" });
  assert.equal(headers.Authorization, "Bearer nvapi-test");
  assert.equal(headers["Content-Type"], "application/json");
});

test("NVIDIA flux-3 body whitelists fields and omits width/height for auto size", () => {
  const req = nvidiaImageAdapter.buildBody(FLUX3, {
    prompt: "a cat",
    size: "auto",
    n: 4,
    quality: "hd",
    response_format: "b64_json",
    mode: "Image Generation",
  });
  assert.deepEqual(req, { prompt: "a cat" });
});

test("NVIDIA flux-3 body snaps to 16px, clamps steps/cfg_scale and enforces the pixel cap", () => {
  const base = nvidiaImageAdapter.buildBody(FLUX3, {
    prompt: "x",
    size: "1000x1000",
    steps: 999,
    cfg_scale: 999,
  });
  assert.equal(base.width, 1008);
  assert.equal(base.height, 1008);
  assert.equal(base.steps, 50);
  assert.equal(base.cfg_scale, 20);

  const lowCfg = nvidiaImageAdapter.buildBody(FLUX3, { prompt: "x", cfg_scale: 1 });
  assert.equal("cfg_scale" in lowCfg, false, "cfg_scale <= 1 must be dropped (flux-3 rejects it)");

  const lowSteps = nvidiaImageAdapter.buildBody(FLUX3, { prompt: "x", steps: 0 });
  assert.equal(lowSteps.steps, 1);

  const large = nvidiaImageAdapter.buildBody(FLUX3, { prompt: "x", size: "1792x1792" });
  assert.equal(large.width <= 1568, true);
  assert.equal(large.height <= 1568, true);
  assert.equal(large.width % 16, 0);
  assert.equal(large.height % 16, 0);
  assert.equal(large.width * large.height <= 1062400, true);

  const wide = nvidiaImageAdapter.buildBody(FLUX3, { prompt: "x", size: "1024x1536" });
  assert.equal(wide.width * wide.height <= 1062400, true);
});

test("NVIDIA flux.2-klein-4b body clamps to its tighter envelope (1344px, 4 steps, cfg<=1)", () => {
  const req = nvidiaImageAdapter.buildBody(FLUX2, {
    prompt: "x",
    size: "2048x2048",
    steps: 5,
    cfg_scale: 3.5,
  });
  assert.equal(req.width, 1024);
  assert.equal(req.height, 1024);
  assert.equal(req.steps, 4);
  assert.equal(req.cfg_scale, 1);

  const ok = nvidiaImageAdapter.buildBody(FLUX2, { prompt: "x", size: "1344x768", steps: 3, cfg_scale: 0 });
  assert.equal(ok.width, 1344);
  assert.equal(ok.height, 768);
  assert.equal(ok.steps, 3);
  assert.equal(ok.cfg_scale, 0);

  const negative = nvidiaImageAdapter.buildBody(FLUX2, { prompt: "x", cfg_scale: -2 });
  assert.equal(negative.cfg_scale, 0);
});

test("NVIDIA image adapter rejects source images (preview is text-to-image only)", () => {
  assert.throws(
    () => nvidiaImageAdapter.buildBody(FLUX2, { prompt: "x", image: "https://example.com/a.png" }),
    /do not accept a source image/i
  );
  assert.doesNotThrow(() => nvidiaImageAdapter.buildBody(FLUX2, { prompt: "x", image: "" }));
});

test("NVIDIA image adapter normalizes artifacts[] into OpenAI data[].b64_json", () => {
  const normalized = nvidiaImageAdapter.normalize({
    artifacts: [
      { base64: "AAAA", finishReason: "SUCCESS" },
      { base64: "", finishReason: "CONTENT_FILTERED" },
    ],
  });
  assert.equal(typeof normalized.created, "number");
  assert.deepEqual(normalized.data, [{ b64_json: "AAAA" }]);

  const empty = nvidiaImageAdapter.normalize({ artifacts: [] });
  assert.deepEqual(empty.data, []);
});

// ── STT dispatch ────────────────────────────────────────────────────────────

function sttConfig() {
  return { ...nvidiaConfig.sttConfig };
}

function makeSttForm(extra = {}) {
  const fd = new FormData();
  fd.set("file", new File([new Uint8Array([1, 2, 3])], "clip.wav", { type: "audio/wav" }));
  for (const [k, v] of Object.entries(extra)) fd.set(k, v);
  return fd;
}

test("NVIDIA STT posts to the per-model NVCF URL with Bearer auth and default language", async () => {
  const sttUrl = nvidiaConfig.models.find((m) => m.id === "nvidia/parakeet-tdt-0.6b").sttUrl;
  await withFetchStub(async () => jsonResponse({ text: "hello world" }), async (calls) => {
    const result = await handleSttCore({
      provider: "nvidia",
      model: "nvidia/parakeet-tdt-0.6b",
      formData: makeSttForm(),
      credentials: { apiKey: "nvapi-test" },
      sttConfig: sttConfig(),
    });
    assert.equal(result.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, sttUrl);
    assert.equal(calls[0].opts.method, "POST");
    assert.equal(calls[0].opts.headers.Authorization, "Bearer nvapi-test");
    const body = calls[0].opts.body;
    assert.equal(body.get("language"), "en-GB");
    assert.equal(body.get("model"), null, "Riva hosted NIMs take language, not a registry model id");
    assert.equal(body.get("file")?.name, "clip.wav");
    assert.deepEqual(await result.response.json(), { text: "hello world" });
  });
});

test("NVIDIA STT resolves the prefix-stripped id published by /v1/models", async () => {
  // GET /v1/models/stt publishes "nvidia/parakeet-tdt-0.6b"; parseModel splits it
  // at the first slash so the handler receives "parakeet-tdt-0.6b".
  const sttUrl = nvidiaConfig.models.find((m) => m.id === "nvidia/parakeet-tdt-0.6b").sttUrl;
  await withFetchStub(async () => jsonResponse({ text: "stripped" }), async (calls) => {
    const result = await handleSttCore({
      provider: "nvidia",
      model: "parakeet-tdt-0.6b",
      formData: makeSttForm(),
      credentials: { apiKey: "nvapi-test" },
      sttConfig: sttConfig(),
    });
    assert.equal(result.success, true);
    assert.equal(calls[0].url, sttUrl);
    assert.equal(calls[0].opts.body.get("language"), "en-GB");
  });
});

test("NVIDIA STT caller-supplied language wins over the model default", async () => {
  await withFetchStub(async () => jsonResponse({ text: "hola" }), async (calls) => {
    const result = await handleSttCore({
      provider: "nvidia",
      model: "nvidia/parakeet-ctc-0.6b-es",
      formData: makeSttForm({ language: "es-ES" }),
      credentials: { apiKey: "nvapi-test" },
      sttConfig: sttConfig(),
    });
    assert.equal(result.success, true);
    assert.equal(calls[0].opts.body.get("language"), "es-ES");
    assert.equal(
      calls[0].url,
      "https://a9eeee8f-b509-4712-b19d-194361fa5f31.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions"
    );
  });
});

test("NVIDIA STT connection baseUrl override beats the per-model NVCF URL", async () => {
  await withFetchStub(async () => jsonResponse({ text: "self hosted" }), async (calls) => {
    const result = await handleSttCore({
      provider: "nvidia",
      model: "nvidia/parakeet-ctc-1.1b-asr",
      formData: makeSttForm(),
      credentials: { apiKey: "nvapi-test", providerSpecificData: { baseUrl: "http://localhost:9000/v1/audio/transcriptions" } },
      sttConfig: sttConfig(),
    });
    assert.equal(result.success, true);
    assert.equal(calls[0].url, "http://localhost:9000/v1/audio/transcriptions");
    assert.equal(calls[0].opts.body.get("language"), "en-US");
  });
});

test("NVIDIA STT surfaces upstream errors with status passthrough", async () => {
  await withFetchStub(async () => jsonResponse({ detail: "bad audio" }, 422), async () => {
    const result = await handleSttCore({
      provider: "nvidia",
      model: "nvidia/parakeet-ctc-0.6b-vi",
      formData: makeSttForm(),
      credentials: { apiKey: "nvapi-test" },
      sttConfig: sttConfig(),
    });
    assert.equal(result.success, false);
    assert.equal(result.status, 422);
  });
});

// ── System One ──────────────────────────────────────────────────────────────

test("NVIDIA System One passes the decision payload through to /v1/systemone", async () => {
  // UI sends "nvidia/nemotron-3.5-decision-8b"; parseModel yields provider+model below.
  const payload = {
    model: "nvidia/nemotron-3.5-decision-8b",
    state: "Please fix this today.",
    questions: { is_urgent: { type: "noul", instructions: "Does this require urgent attention?" } },
  };
  assert.equal(
    validateSystemonePayload(payload, "nvidia", "nemotron-3.5-decision-8b"),
    null
  );
  assert.equal(
    validateSystemonePayload({ model: "x", state: "s" }, "nvidia", "nemotron-3.5-decision-8b"),
    "Missing required field: questions"
  );

  const upstream = {
    model: "nvidia/nemotron-3.5-decision-8b",
    answers: { is_urgent: { type: "noul", noul: 0.99, confidence: 0.99 } },
    usage: { input_tokens: 312, output_tokens: 48 },
  };
  await withFetchStub(async () => jsonResponse(upstream), async (calls) => {
    const result = await handleSystemoneCore({
      body: payload,
      modelInfo: { provider: "nvidia", model: "nemotron-3.5-decision-8b" },
      credentials: { apiKey: "nvapi-test" },
    });
    assert.equal(result.success, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://integrate.api.nvidia.com/v1/systemone");
    assert.equal(calls[0].opts.headers.Authorization, "Bearer nvapi-test");
    const sent = JSON.parse(calls[0].opts.body);
    assert.equal(sent.model, "nvidia/nemotron-3.5-decision-8b");
    assert.deepEqual(sent.questions, payload.questions);
    assert.deepEqual(result.usage, { prompt_tokens: 312, completion_tokens: 48 });
    const responseBody = await result.response.json();
    assert.deepEqual(responseBody.answers, upstream.answers);
  });
});

// ── capabilities ────────────────────────────────────────────────────────────

test("NVIDIA omni model reports vision for the imageToText lane", () => {
  const caps = getCapabilitiesForModel("nvidia", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning");
  assert.equal(caps.vision, true);
  assert.equal(caps.reasoning, true);
  assert.equal(caps.tools, false);
});
