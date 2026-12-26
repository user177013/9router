// Provider Response (Raw) for streaming requests, plus the routed-model
// (`actualModel`) it carries. Kilo Code / OpenRouter Auto answers with the
// concrete model it picked in the top-level `model` field of each chunk; the
// drawer used to show the assembled assistant text in both panels, so the raw
// response had to be captured at the SSE boundary and the routed model had to
// be extracted before any backfill overwrites it.
import { describe, it, expect, vi } from "vitest";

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
import { extractResponseModel, extractResponseModelFromText } from "../../open-sse/utils/streamHelpers.js";
import { redactProviderStreamText } from "../../open-sse/utils/requestLogger.js";

const enc = new TextEncoder();
const LOG = { line: vi.fn(), errorLine: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

const PROVIDER = "kilocode";
const REQUESTED_MODEL = "kilo-auto/free";
const ACTUAL_MODEL = "anthropic/claude-sonnet-4-20250514";

function sseFrames(actualModel = ACTUAL_MODEL) {
  const chunk = (delta, extra = {}) => `data: ${JSON.stringify({
    id: "gen-1",
    object: "chat.completion.chunk",
    ...(actualModel ? { model: actualModel } : {}),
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

// Enqueue the text in small fixed-size slices so multi-byte split handling and
// the raw capture are exercised across chunk boundaries.
function slicedStream(text, size = 23) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= text.length) return controller.close();
      controller.enqueue(enc.encode(text.slice(offset, offset + size)));
      offset += size;
    },
  });
}

function drainingStream(onPullAfterFirst = null) {
  let step = 0;
  return new ReadableStream({
    pull(controller) {
      if (step === 0) {
        step++;
        controller.enqueue(enc.encode(onPullAfterFirst.chunk));
        return;
      }
      controller.error(new Error("socket hang up"));
    },
  });
}

async function runStream({ frames, rawText = null, sourceFormat = FORMATS.OPENAI, targetFormat = FORMATS.OPENAI, body = null }) {
  saveRequestDetail.mockClear();
  const requestBody = body || { model: REQUESTED_MODEL, stream: true, messages: [{ role: "user", content: "hi" }] };
  const streamController = createStreamController({ log: LOG, provider: PROVIDER, model: REQUESTED_MODEL });
  const { onStreamComplete, streamDetailId } = buildOnStreamComplete({
    provider: PROVIDER, model: REQUESTED_MODEL, connectionId: "conn-1", apiKey: "sk-test",
    requestStartTime: Date.now() - 5, body: requestBody, stream: true,
    clientRawRequest: { endpoint: "/v1/chat/completions" }, reqTag: "raw-test", log: LOG,
  });
  const result = await handleStreamingResponse({
    providerResponse: new Response(rawText !== null ? slicedStream(rawText) : framesStream(frames), {
      status: 200, headers: { "Content-Type": "text/event-stream" },
    }),
    provider: PROVIDER, model: REQUESTED_MODEL, sourceFormat, targetFormat, body: requestBody, stream: true,
    requestStartTime: Date.now() - 5, connectionId: "conn-1", apiKey: "sk-test",
    streamController, onStreamComplete, streamDetailId, reqTag: "raw-test", log: LOG,
  });
  const out = await result.response.text();
  const details = saveRequestDetail.mock.calls.map(([d]) => d);
  return { out, details, final: details[details.length - 1] };
}

function framesStream(frames) {
  return slicedStream(frames.join(""), 23);
}

describe("extractResponseModel", () => {
  it("reads the model from the shapes routed providers emit", () => {
    expect(extractResponseModel({ model: "anthropic/claude-sonnet-4-20250514" })).toBe("anthropic/claude-sonnet-4-20250514");
    expect(extractResponseModel({ message: { model: "m1" } })).toBe("m1");
    expect(extractResponseModel({ response: { model: "m2" } })).toBe("m2");
    expect(extractResponseModel({ modelVersion: "gemini-2.5-pro" })).toBe("gemini-2.5-pro");
    expect(extractResponseModel({ response: { modelVersion: "gemini-2.5-flash" } })).toBe("gemini-2.5-flash");
    expect(extractResponseModel({ data: { model: "m3" } })).toBe("m3");
  });

  it("ignores blanks and non-objects", () => {
    expect(extractResponseModel({ model: "   " })).toBe(null);
    expect(extractResponseModel({})).toBe(null);
    expect(extractResponseModel(null)).toBe(null);
    expect(extractResponseModel("m")).toBe(null);
  });

  it("scans raw SSE/NDJSON text when no chunk was parsed", () => {
    expect(extractResponseModelFromText(`data: {"model":"a/b"}\n\ndata: [DONE]\n\n`)).toBe("a/b");
    expect(extractResponseModelFromText(`event: response.created\ndata: {"response":{"model":"c/d"}}`)).toBe("c/d");
    expect(extractResponseModelFromText(`{"model":"nd-json"}\n`)).toBe("nd-json");
    expect(extractResponseModelFromText("not json at all")).toBe(null);
    expect(extractResponseModelFromText("")).toBe(null);
  });
});

describe("redactProviderStreamText", () => {
  it("redacts private reasoning fields but keeps SSE framing", () => {
    const raw = [
      "event: chunk",
      `data: {"model":"m","reasoning_opaque":"secret-opaque","choices":[]}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const out = redactProviderStreamText(raw);
    expect(out).toContain("event: chunk");
    expect(out).toContain("data: [DONE]");
    expect(out).toContain("[redacted]");
    expect(out).not.toContain("secret-opaque");
    expect(out).toContain('"model":"m"');
  });

  it("redacts plain NDJSON lines and leaves non-JSON text untouched", () => {
    expect(redactProviderStreamText(`{"reasoning_signature":"sig"}\n`)).toContain("[redacted]");
    expect(redactProviderStreamText(": keep-alive\n")).toBe(": keep-alive\n");
  });
});

describe("streaming pipeline raw provider response", () => {
  it("stores the raw upstream SSE in providerResponse while response.content stays the assembled text", async () => {
    const frames = sseFrames();
    const rawText = frames.join("");
    const { final, out } = await runStream({ frames });

    expect(out).toContain("Hello");
    expect(final.providerResponse).toBe(rawText);
    expect(final.providerResponse).toContain(`"model":"${ACTUAL_MODEL}"`);
    expect(final.providerResponse).toContain("[DONE]");
    expect(final.response.content).toBe("Hello world");
    expect(final.providerResponse).not.toBe(final.response.content);
    expect(final.actualModel).toBe(ACTUAL_MODEL);
    expect(final.model).toBe(REQUESTED_MODEL);
    expect(final.status).toBe("success");
  });

  it("captures the raw SSE and routed model when the client format is translated", async () => {
    const frames = sseFrames();
    const rawText = frames.join("");
    const { final, out } = await runStream({ frames, sourceFormat: FORMATS.CLAUDE, targetFormat: FORMATS.OPENAI });

    expect(out).toContain("content_block_delta");
    expect(final.providerResponse).toBe(rawText);
    expect(final.providerResponse).toContain(`"model":"${ACTUAL_MODEL}"`);
    expect(final.response.content).toBe("Hello world");
    expect(final.actualModel).toBe(ACTUAL_MODEL);
  });

  it("does not invent an actual model when the upstream never reports one", async () => {
    const { final } = await runStream({ frames: sseFrames(null) });
    expect(final.actualModel).toBe(null);
    expect(final.model).toBe(REQUESTED_MODEL);
    expect(typeof final.providerResponse).toBe("string");
  });

  it("keeps partial raw bytes and resolves the model when the stream aborts mid-frame", async () => {
    saveRequestDetail.mockClear();
    const partial = `data: {"id":"gen-1","model":"${ACTUAL_MODEL}","choices":[{"index":0,"delta":{"content":"par`;
    const requestBody = { model: REQUESTED_MODEL, stream: true, messages: [{ role: "user", content: "hi" }] };
    const streamController = createStreamController({ log: LOG, provider: PROVIDER, model: REQUESTED_MODEL });
    const { onStreamComplete, streamDetailId } = buildOnStreamComplete({
      provider: PROVIDER, model: REQUESTED_MODEL, connectionId: "conn-1", apiKey: "sk-test",
      requestStartTime: Date.now() - 5, body: requestBody, stream: true,
      clientRawRequest: { endpoint: "/v1/chat/completions" }, reqTag: "raw-abort", log: LOG,
    });
    const result = await handleStreamingResponse({
      providerResponse: new Response(drainingStream({ chunk: partial }), {
        status: 200, headers: { "Content-Type": "text/event-stream" },
      }),
      provider: PROVIDER, model: REQUESTED_MODEL, sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI,
      body: requestBody, stream: true, requestStartTime: Date.now() - 5, connectionId: "conn-1", apiKey: "sk-test",
      streamController, onStreamComplete, streamDetailId, reqTag: "raw-abort", log: LOG,
    });
    await result.response.text().catch(() => {});

    const details = saveRequestDetail.mock.calls.map(([d]) => d);
    const last = details[details.length - 1];
    expect(last.status).toBe("error");
    expect(typeof last.providerResponse).toBe("string");
    expect(last.providerResponse).toContain(ACTUAL_MODEL);
    // The line never completed, so the model came from scanning the raw bytes.
    expect(last.actualModel).toBe(ACTUAL_MODEL);
    expect(last.response.content).toBe("");
  });

  it("getRawProviderResponse exposes exactly what the upstream sent", async () => {
    const rawText = sseFrames().join("");
    const onComplete = vi.fn();
    const transform = createPassthroughStreamWithLogger(PROVIDER, null, REQUESTED_MODEL, "conn-1", { messages: [] }, onComplete);
    const reader = slicedStream(rawText).pipeThrough(transform).getReader();
    const decoder = new TextDecoder();
    let emitted = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      emitted += decoder.decode(value, { stream: true });
    }
    emitted += decoder.decode();

    expect(emitted).toContain("Hello");
    const meta = transform.getRawProviderResponse();
    expect(meta.rawResponse).toBe(rawText);
    expect(meta.rawResponseTruncated).toBe(false);
    expect(meta.rawResponseTotalChars).toBe(rawText.length);
    expect(meta.upstreamModel).toBe(ACTUAL_MODEL);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][3]).toMatchObject({
      rawResponse: rawText,
      upstreamModel: ACTUAL_MODEL,
    });
  });
});
