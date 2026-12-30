/**
 * Kiro refusal classification.
 *
 * Kiro ends a blocked turn with metadataEvent.stopReason "content_filtered"
 * and carries the classification in metadataEvent.stopDetails.refusal
 * ({ category, explanation } — categories seen live: CYBER, BIO, CBRN,
 * REASONING_EXTRACTION).
 *
 * Client-facing contract (compat-safe, mirrors Anthropic's refusal shape):
 *   - OpenAI chat: finish_reason "content_filter" + sibling
 *     stop_details { type: "refusal", category, explanation }
 *   - Claude: stop_reason "refusal" + stop_details
 *   - Responses: response.incomplete / status "incomplete" with
 *     incomplete_details.reason "content_filter" + stop_details
 * Combo empty-failover already treats content_filter as no-retry.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args)
}));

const { KiroExecutor } = await import("../../open-sse/executors/kiro.js");
const { kiroToClaudeResponse, kiroToClaudeNonStreaming } = await import(
  "../../open-sse/translator/response/kiro-to-claude.js"
);
const { openaiToClaudeResponse } = await import("../../open-sse/translator/response/openai-to-claude.js");
const { openAICompletionToClaudeMessage } = await import("../../open-sse/translator/concerns/claudeMessage.js");
const { openaiToOpenAIResponsesResponse, openaiResponsesToOpenAIResponse } = await import(
  "../../open-sse/translator/response/openai-responses.js"
);
const { parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { translateNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");
const { createSSEStream } = await import("../../open-sse/utils/stream.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { initState } = await import("../../open-sse/translator/index.js");

const EXPLANATION =
  "The selected model cannot continue this conversation. Please select a different model, or start a new conversation, or rewind the current conversation to an earlier point and try a different approach.";

const STOP_DETAILS = {
  type: "refusal",
  category: "CYBER",
  explanation: EXPLANATION,
};

const enc = new TextEncoder();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeHeader(name, value) {
  const nb = enc.encode(name);
  const vb = enc.encode(value);
  const bytes = new Uint8Array(1 + nb.length + 3 + vb.length);
  let offset = 0;
  bytes[offset++] = nb.length;
  bytes.set(nb, offset);
  offset += nb.length;
  bytes[offset++] = 7;
  new DataView(bytes.buffer).setUint16(offset, vb.length, false);
  offset += 2;
  bytes.set(vb, offset);
  return bytes;
}

function frame(eventType, payload) {
  const headers = encodeHeader(":event-type", eventType);
  const payloadBytes = enc.encode(JSON.stringify(payload));
  const totalLength = 12 + headers.byteLength + payloadBytes.byteLength + 4;
  const f = new Uint8Array(totalLength);
  const view = new DataView(f.buffer);
  view.setUint32(0, totalLength, false);
  view.setUint32(4, headers.byteLength, false);
  f.set(headers, 12);
  f.set(payloadBytes, 12 + headers.byteLength);
  view.setUint32(8, crc32(f.subarray(0, 8)), false);
  view.setUint32(totalLength - 4, crc32(f.subarray(0, totalLength - 4)), false);
  return f;
}

function eventStream(frames) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const value of frames) controller.enqueue(value);
      controller.close();
    }
  }), { status: 200 });
}

async function executeRefusal() {
  fetchMock.mockResolvedValueOnce(eventStream([
    frame("assistantResponseEvent", { content: "private blocked output" }),
    frame("metadataEvent", {
      stopReason: "content_filtered",
      stopDetails: { refusal: { category: "CYBER", explanation: EXPLANATION } }
    })
  ]));
  const result = await new KiroExecutor().execute({
    model: "kr/claude-opus-4.8",
    body: { conversationState: {} },
    stream: true,
    credentials: { accessToken: "test-token", providerSpecificData: { kiroToolCallRepair: true } }
  });
  return await result.response.text();
}

async function runStream(lines, sourceFormat, targetFormat = FORMATS.OPENAI, provider = "kiro") {
  const stream = createSSEStream({
    mode: "translate",
    targetFormat,
    sourceFormat,
    provider,
    model: "kr/claude-opus-4.8",
    body: { model: "kr/claude-opus-4.8", stream: true, messages: [{ role: "user", content: "hi" }] }
  });
  const input = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(enc.encode(line));
      controller.close();
    }
  });
  return await new Response(input.pipeThrough(stream)).text();
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("Kiro executor: refusal classification", () => {
  it("emits a content_filter finish chunk carrying stop_details.category", async () => {
    const body = await executeRefusal();

    expect(body).toContain('"finish_reason":"content_filter"');
    expect(body).toContain('"stop_details":{"type":"refusal","category":"CYBER"');
    expect(body).toContain(EXPLANATION.slice(0, 40));
    expect(body).toContain("data: [DONE]");
    // Partial output stays private, same as before.
    expect(body).not.toContain("private blocked output");
    expect(body).not.toContain("kiro_terminal_refusal");
  });

  it("keeps the category for each upstream refusal category", async () => {
    for (const category of ["CYBER", "BIO", "CBRN", "REASONING_EXTRACTION"]) {
      fetchMock.mockResolvedValueOnce(eventStream([
        frame("metadataEvent", { stopReason: "content_filtered", stopDetails: { refusal: { category } } })
      ]));
      const result = await new KiroExecutor().execute({
        model: "kr/claude-opus-4.8",
        body: { conversationState: {} },
        stream: true,
        credentials: { accessToken: "test-token", providerSpecificData: { kiroToolCallRepair: true } }
      });
      const body = await result.response.text();
      expect(body).toContain(`"category":"${category}"`);
    }
  });

  it("still emits content_filter without stop_details when upstream omits stopDetails", async () => {
    fetchMock.mockResolvedValueOnce(eventStream([
      frame("metadataEvent", { stopReason: "content_filtered" })
    ]));
    const result = await new KiroExecutor().execute({
      model: "kr/claude-opus-4.8",
      body: { conversationState: {} },
      stream: true,
      credentials: { accessToken: "test-token", providerSpecificData: { kiroToolCallRepair: true } }
    });
    const body = await result.response.text();
    expect(body).toContain('"finish_reason":"content_filter"');
    expect(body).not.toContain("stop_details");
  });
});

describe("Kiro translators: stop_details forwarding", () => {
  const finishChunk = {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "kr/claude-opus-4.8",
    choices: [{ index: 0, delta: {}, finish_reason: "content_filter", stop_details: STOP_DETAILS }]
  };

  it("kiro-to-claude emits stop_reason refusal + stop_details on message_delta", () => {
    const state = {};
    const events = kiroToClaudeResponse(finishChunk, state) || [];
    const delta = events.find((e) => e.type === "message_delta");
    expect(delta.delta.stop_reason).toBe("refusal");
    expect(delta.delta.stop_details).toEqual(STOP_DETAILS);
  });

  it("kiro-to-claude non-streaming carries stop_details", () => {
    const message = kiroToClaudeNonStreaming({
      choices: [{
        message: { content: "" },
        finish_reason: "content_filter",
        stop_details: STOP_DETAILS
      }]
    });
    expect(message.stop_reason).toBe("refusal");
    expect(message.stop_details).toEqual(STOP_DETAILS);
  });

  it("openai-to-claude (harness path) carries stop_details", () => {
    const state = initState(FORMATS.OPENAI);
    const events = openaiToClaudeResponse(finishChunk, state) || [];
    const delta = events.find((e) => e.type === "message_delta");
    expect(delta.delta.stop_reason).toBe("refusal");
    expect(delta.delta.stop_details).toEqual(STOP_DETAILS);
  });

  it("non-streaming claude message carries stop_details", () => {
    const message = openAICompletionToClaudeMessage({
      id: "chatcmpl-1",
      model: "kr/claude-opus-4.8",
      choices: [{
        message: { role: "assistant", content: "" },
        finish_reason: "content_filter",
        stop_details: STOP_DETAILS
      }]
    });
    expect(message.stop_reason).toBe("refusal");
    expect(message.stop_details).toEqual(STOP_DETAILS);
  });
});

describe("Responses clients", () => {
  it("streaming: a content_filter finish becomes response.incomplete + stop_details", () => {
    const state = initState(FORMATS.OPENAI);
    state.responseId = "resp_1";
    const events = openaiToOpenAIResponsesResponse({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "kr/claude-opus-4.8",
      choices: [{ index: 0, delta: {}, finish_reason: "content_filter", stop_details: STOP_DETAILS }]
    }, state);
    const incomplete = events.find((e) => e.event === "response.incomplete");
    expect(incomplete).toBeTruthy();
    expect(incomplete.data.response.status).toBe("incomplete");
    expect(incomplete.data.response.incomplete_details).toEqual({ reason: "content_filter" });
    expect(incomplete.data.response.stop_details).toEqual(STOP_DETAILS);
    expect(events.some((e) => e.event === "response.completed")).toBe(false);
  });

  it("streaming: response.incomplete from a Responses upstream maps back to content_filter + stop_details", () => {
    const state = {};
    const chunk = openaiResponsesToOpenAIResponse({
      type: "response.incomplete",
      response: {
        id: "resp_1",
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        stop_details: STOP_DETAILS
      }
    }, state);
    expect(chunk.choices[0].finish_reason).toBe("content_filter");
    expect(chunk.choices[0].stop_details).toEqual(STOP_DETAILS);
  });

  it("non-streaming chat -> responses marks the turn incomplete", () => {
    const out = translateNonStreamingResponse({
      id: "chatcmpl-1",
      model: "kr/claude-opus-4.8",
      choices: [{
        message: { role: "assistant", content: "" },
        finish_reason: "content_filter",
        stop_details: STOP_DETAILS
      }]
    }, FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES);
    expect(out.status).toBe("incomplete");
    expect(out.incomplete_details).toEqual({ reason: "content_filter" });
    expect(out.stop_details).toEqual(STOP_DETAILS);
  });
});

describe("forced SSE -> JSON and end-to-end stream", () => {
  it("parseSSEToOpenAIResponse keeps stop_details on the aggregated choice", () => {
    const sse = [
      `data: ${JSON.stringify({ id: "chatcmpl-1", created: 1, model: "kr/claude-opus-4.8", choices: [{ index: 0, delta: {}, finish_reason: "content_filter", stop_details: STOP_DETAILS }] })}`,
      "data: [DONE]",
      ""
    ].join("\n\n");
    const parsed = parseSSEToOpenAIResponse(sse, "kr/claude-opus-4.8");
    expect(parsed.choices[0].finish_reason).toBe("content_filter");
    expect(parsed.choices[0].stop_details).toEqual(STOP_DETAILS);
  });

  it("OpenAI client through the real stream transform receives content_filter + stop_details", async () => {
    const body = await runStream([
      `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "kr/claude-opus-4.8", choices: [{ index: 0, delta: {}, finish_reason: "content_filter", stop_details: STOP_DETAILS }] })}\n\n`,
      "data: [DONE]\n\n"
    ], FORMATS.OPENAI, FORMATS.KIRO, "kiro");
    const final = body
      .split("\n")
      .filter((l) => l.startsWith("data: ") && l.includes('"finish_reason"'))
      .map((l) => JSON.parse(l.slice(6)));
    expect(final.length).toBeGreaterThan(0);
    const last = final[final.length - 1];
    expect(last.choices[0].finish_reason).toBe("content_filter");
    expect(last.choices[0].stop_details).toEqual(STOP_DETAILS);
  });

  it("Claude client through the real stream transform receives stop_reason refusal + stop_details", async () => {
    const body = await runStream([
      `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "kr/claude-opus-4.8", choices: [{ index: 0, delta: {}, finish_reason: "content_filter", stop_details: STOP_DETAILS }] })}\n\n`,
      "data: [DONE]\n\n"
    ], FORMATS.CLAUDE, FORMATS.KIRO, "kiro");
    const deltaLine = body
      .split("\n")
      .filter((l) => l.startsWith("data: ") && l.includes('"message_delta"'))
      .map((l) => JSON.parse(l.slice(6)));
    expect(deltaLine.length).toBeGreaterThan(0);
    const delta = deltaLine[deltaLine.length - 1];
    expect(delta.delta.stop_reason).toBe("refusal");
    expect(delta.delta.stop_details).toEqual(STOP_DETAILS);
  });
});
