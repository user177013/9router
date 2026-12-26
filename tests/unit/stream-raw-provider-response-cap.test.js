// Raw provider-response capture is bounded in memory so a runaway stream can't
// grow without limit. The cap must be reported honestly (bytes kept vs total)
// and must not break routed-model extraction or the assembled client content.
import { describe, it, expect, vi } from "vitest";

vi.hoisted(() => {
  process.env.RAW_PROVIDER_RESPONSE_MAX_CHARS = "64";
});

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));

import { saveRequestDetail } from "@/lib/usageDb.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const enc = new TextEncoder();
const LOG = { line: vi.fn(), errorLine: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const CAP = 64;
const ACTUAL_MODEL = "anthropic/claude-sonnet-4-20250514";

function frames() {
  const chunk = (delta, extra = {}) => `data: ${JSON.stringify({
    id: "gen-1",
    model: ACTUAL_MODEL,
    choices: [{ index: 0, delta, finish_reason: extra.finish_reason ?? null }],
    ...(extra.usage ? { usage: extra.usage } : {}),
  })}\n\n`;
  return [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "Hello" }),
    chunk({ content: " world" }),
    chunk({}, { finish_reason: "stop", usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } }),
    "data: [DONE]\n\n",
  ];
}

function sseStream(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text));
      controller.close();
    },
  });
}

describe("raw provider response cap", () => {
  it("captures at most the cap and reports the total upstream size", async () => {
    const rawText = frames().join("");
    expect(rawText.length).toBeGreaterThan(CAP);
    const onComplete = vi.fn();
    const transform = createPassthroughStreamWithLogger("kilocode", null, "kilo-auto/free", "conn-1", { messages: [] }, onComplete);
    const reader = sseStream(rawText).pipeThrough(transform).getReader();
    while (!(await reader.read()).done) { /* drain */ }

    const meta = transform.getRawProviderResponse();
    expect(meta.rawResponse.length).toBe(CAP);
    expect(meta.rawResponse).toBe(rawText.slice(0, CAP));
    expect(meta.rawResponseTruncated).toBe(true);
    expect(meta.rawResponseTotalChars).toBe(rawText.length);
    expect(meta.upstreamModel).toBe(ACTUAL_MODEL);
  });

  it("marks the truncation in the saved detail while keeping content and actual model", async () => {
    saveRequestDetail.mockClear();
    const rawText = frames().join("");
    const requestBody = { model: "kilo-auto/free", stream: true, messages: [{ role: "user", content: "hi" }] };
    const streamController = createStreamController({ log: LOG, provider: "kilocode", model: "kilo-auto/free" });
    const { onStreamComplete, streamDetailId } = buildOnStreamComplete({
      provider: "kilocode", model: "kilo-auto/free", connectionId: "conn-1", apiKey: "sk-test",
      requestStartTime: Date.now() - 5, body: requestBody, stream: true,
      clientRawRequest: { endpoint: "/v1/chat/completions" }, reqTag: "raw-cap", log: LOG,
    });
    const result = await handleStreamingResponse({
      providerResponse: new Response(sseStream(rawText), { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      provider: "kilocode", model: "kilo-auto/free", sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI,
      body: requestBody, stream: true, requestStartTime: Date.now() - 5, connectionId: "conn-1", apiKey: "sk-test",
      streamController, onStreamComplete, streamDetailId, reqTag: "raw-cap", log: LOG,
    });
    await result.response.text();

    const details = saveRequestDetail.mock.calls.map(([d]) => d);
    const last = details[details.length - 1];
    expect(last.providerResponse.startsWith(rawText.slice(0, CAP))).toBe(true);
    expect(last.providerResponse.endsWith(`\n[truncated: captured ${CAP} of ${rawText.length} chars]`)).toBe(true);
    expect(last.response.content).toBe("Hello world");
    expect(last.actualModel).toBe(ACTUAL_MODEL);
  });
});
