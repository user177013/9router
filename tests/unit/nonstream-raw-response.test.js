// Non-streaming responses already persisted the whole JSON body as the raw
// provider response; the routed-model field was missing. Kilo Code / OpenRouter
// Auto report the concrete model in the top-level `model` field.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));

import { saveRequestDetail } from "@/lib/usageDb.js";
import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const ACTUAL_MODEL = "anthropic/claude-sonnet-4-20250514";

function context(body) {
  const raw = JSON.stringify(body);
  return {
    providerResponse: new Response(raw, { status: 200, headers: { "content-type": "application/json" } }),
    provider: "kilocode", model: "kilo-auto/free", sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI,
    body: { model: "kilo-auto/free", stream: false, messages: [{ role: "user", content: "hi" }] }, stream: false,
    requestStartTime: Date.now() - 2, connectionId: "conn-1", apiKey: "sk-test",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    onRequestSuccess: vi.fn(), trackDone: vi.fn(), appendLog: vi.fn(),
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
    log: { line: vi.fn() },
    raw,
  };
}

describe("non-streaming raw provider response + actual model", () => {
  it("persists the upstream JSON body and the reported model", async () => {
    saveRequestDetail.mockClear();
    const body = {
      id: "gen-1", object: "chat.completion", created: 1700000000, model: ACTUAL_MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
    };
    const ctx = context(body);

    const result = await handleNonStreamingResponse(ctx);
    expect(result.success).toBe(true);
    expect(await result.response.json()).toMatchObject({ model: ACTUAL_MODEL });

    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.providerResponse).toMatchObject({ model: ACTUAL_MODEL });
    expect(detail.actualModel).toBe(ACTUAL_MODEL);
    expect(detail.model).toBe("kilo-auto/free");
    expect(detail.response.content).toBe("Hello");
  });

  it("falls back to modelVersion for Gemini-shaped bodies", async () => {
    saveRequestDetail.mockClear();
    const body = {
      candidates: [{ content: { role: "model", parts: [{ text: "Hi" }] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      modelVersion: "gemini-2.5-pro",
    };
    const ctx = context(body);
    ctx.provider = "kilocode";
    ctx.targetFormat = FORMATS.GEMINI;
    ctx.sourceFormat = FORMATS.OPENAI;

    const result = await handleNonStreamingResponse(ctx);
    expect(result.success).toBe(true);
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.actualModel).toBe("gemini-2.5-pro");
  });

  it("leaves actualModel null when the upstream reports none", async () => {
    saveRequestDetail.mockClear();
    const ctx = context({
      choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    const result = await handleNonStreamingResponse(ctx);
    expect(result.success).toBe(true);
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.actualModel).toBe(null);
  });
});
