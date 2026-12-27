// Usage → Details drawer: folding raw provider SSE/NDJSON streams back into a
// single readable response, plus JSON tokenization for the syntax-colored view.
import { describe, it, expect } from "vitest";
import {
  parseProviderResponse,
  parseSSEFrames,
  stripTruncationMarkers,
} from "@/app/(dashboard)/dashboard/usage/components/providerResponse.js";
import {
  decodeJsonStringLiteral,
  tokenizeJson,
} from "@/app/(dashboard)/dashboard/usage/components/jsonHighlight.js";

const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

function openaiStream({ finish = true, done = true } = {}) {
  const chunks = [
    frame({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "routed/model", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }),
    frame({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "routed/model", choices: [{ index: 0, delta: { reasoning_content: "Think " }, finish_reason: null }] }),
    frame({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "routed/model", choices: [{ index: 0, delta: { reasoning_content: "hard." }, finish_reason: null }] }),
    frame({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "routed/model", choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] }),
    frame({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "routed/model", choices: [{ index: 0, delta: { content: " world" }, finish_reason: null }] }),
  ];
  if (finish) {
    chunks.push(frame({
      id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "routed/model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }));
  }
  if (done) chunks.push("data: [DONE]\n\n");
  return chunks.join("");
}

describe("stripTruncationMarkers", () => {
  it("peels the store marker and reports shown/total", () => {
    const out = stripTruncationMarkers('data: {"a":1}\n[truncated: showing 5120 of 9000 chars]');
    expect(out.body).toBe('data: {"a":1}');
    expect(out.truncation).toEqual({ shown: 5120, total: 9000, kind: "store" });
  });

  it("leaves clean text alone", () => {
    expect(stripTruncationMarkers("data: [DONE]\n\n")).toEqual({ body: "data: [DONE]\n\n", truncation: null });
  });
});

describe("parseSSEFrames", () => {
  it("skips comments, keeps event names and marks unparsed frames", () => {
    const text = [
      ": ping",
      "",
      "event: message",
      'data: {"a":1}',
      "",
      "data: {broken",
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const { frames, unparsed, sawData } = parseSSEFrames(text);
    expect(sawData).toBe(true);
    expect(unparsed).toBe(1);
    expect(frames).toEqual([
      { event: "message", data: { a: 1 } },
      { event: null, unparsed: true, raw: "{broken" },
      { event: null, done: true },
    ]);
  });
});

describe("parseProviderResponse — OpenAI-compatible SSE", () => {
  it("folds a complete stream into one chat.completion JSON", () => {
    const raw = openaiStream();
    const view = parseProviderResponse(raw);
    expect(view.kind).toBe("stream");
    expect(view.format).toBe("openai");
    expect(view.complete).toBe(true);
    expect(view.frames).toBe(6);
    expect(view.parsed).toMatchObject({
      object: "chat.completion",
      id: "chatcmpl-1",
      created: 1700000000,
      model: "routed/model",
      choices: [{
        index: 0,
        message: { role: "assistant", content: "Hello world", reasoning_content: "Think hard." },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });
  });

  it("folds tool call fragments by index", () => {
    const toolChunk = (delta, finish = null) => frame({
      id: "c1", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const raw = [
      toolChunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "" } }] }),
      toolChunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
      toolChunk({ tool_calls: [{ index: 0, function: { arguments: '"a.js"}' } }] }, "tool_calls"),
      "data: [DONE]\n\n",
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.complete).toBe(true);
    const [choice] = view.parsed.choices;
    expect(choice.message.content).toBeNull();
    expect(choice.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } },
    ]);
    expect(choice.finish_reason).toBe("tool_calls");
  });

  it("lets later reasoning aliases merge without duplicating text", () => {
    const raw = [
      frame({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning: "One", reasoning_details: [{ type: "reasoning.text", text: "One" }] } }] }),
      frame({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning_content: " two" }, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.parsed.choices[0].message.reasoning_content).toBe("One two");
  });

  it("parses the captured prefix of a truncated stream and flags it partial", () => {
    const full = openaiStream();
    // Cut mid-frame (right after the "Hello" frame) and append the store marker.
    const cut = full.slice(0, full.indexOf('"content":" world"') + 12);
    const raw = `${cut}\n[truncated: showing 5120 of 29182 chars]`;
    const view = parseProviderResponse(raw);
    expect(view.kind).toBe("stream");
    expect(view.format).toBe("openai");
    expect(view.complete).toBe(false);
    expect(view.truncated).toBe(true);
    expect(view.truncation).toMatchObject({ kind: "store", total: 29182 });
    expect(view.parsed.choices[0].message.content).toBe("Hello");
  });

  it("turns an error-frame stream into a readable error object", () => {
    const raw = `: ping\n\ndata: {"error":{"code":400,"message":"Upstream provider error","type":"upstream_error"}}\n\ndata: [DONE]\n\n`;
    const view = parseProviderResponse(raw);
    expect(view.kind).toBe("stream");
    expect(view.format).toBe("error");
    expect(view.complete).toBe(true);
    expect(view.parsed).toEqual({ error: { code: 400, message: "Upstream provider error", type: "upstream_error" } });
  });

  it("keeps usage max-merged when the provider repeats it per chunk", () => {
    const raw = [
      frame({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "a" } }], usage: { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 } }),
      frame({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "b" }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 3, total_tokens: 3 } }),
      "data: [DONE]\n\n",
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.parsed.usage).toMatchObject({ prompt_tokens: 100, completion_tokens: 3 });
  });
});

describe("parseProviderResponse — other stream formats", () => {
  it("folds Claude message/content_block events", () => {
    const raw = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","role":"assistant","model":"claude-test","content":[],"usage":{"input_tokens":12,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"x\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.format).toBe("claude");
    expect(view.complete).toBe(true);
    expect(view.parsed).toMatchObject({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      stop_reason: "tool_use",
      usage: { input_tokens: 12, output_tokens: 9 },
    });
    expect(view.parsed.content).toEqual([
      { type: "text", text: "Hi" },
      { type: "tool_use", id: "toolu_1", name: "search", input: { q: "x" } },
    ]);
  });

  it("folds Responses API events into the completed response", () => {
    const raw = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","object":"response","model":"gpt-x","status":"in_progress","output":[]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"Hel"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"lo"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","model":"gpt-x","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}]}],"usage":{"input_tokens":2,"output_tokens":2}}}\n\n',
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.format).toBe("responses");
    expect(view.complete).toBe(true);
    expect(view.parsed.id).toBe("resp_1");
    expect(view.parsed.output[0].content[0].text).toBe("Hello");
  });

  it("folds Gemini candidate parts and usageMetadata", () => {
    const raw = [
      frame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Hel" }] } }] }),
      frame({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }, modelVersion: "gemini-test" }),
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.format).toBe("gemini");
    expect(view.complete).toBe(true);
    expect(view.parsed.candidates[0].content.parts).toEqual([{ text: "Hello" }]);
    expect(view.parsed.usageMetadata).toEqual({ promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 });
    expect(view.parsed.modelVersion).toBe("gemini-test");
  });

  it("folds Ollama NDJSON streams", () => {
    const raw = [
      '{"model":"llama3","created_at":"2026-01-01T00:00:00Z","message":{"role":"assistant","content":"Hi "},"done":false}\n',
      '{"model":"llama3","created_at":"2026-01-01T00:00:00Z","message":{"role":"assistant","content":"there"},"done":false}\n',
      '{"model":"llama3","created_at":"2026-01-01T00:00:00Z","message":{"role":"assistant","content":""},"done":true,"prompt_eval_count":5,"eval_count":2}\n',
    ].join("");
    const view = parseProviderResponse(raw);
    expect(view.format).toBe("ollama");
    expect(view.complete).toBe(true);
    expect(view.parsed).toMatchObject({
      model: "llama3",
      message: { role: "assistant", content: "Hi there" },
      done: true,
      prompt_eval_count: 5,
      eval_count: 2,
    });
  });
});

describe("parseProviderResponse — non-stream payloads", () => {
  it("returns plain JSON bodies as parsed values", () => {
    const view = parseProviderResponse('{"id":"x","choices":[]}');
    expect(view.kind).toBe("json");
    expect(view.complete).toBe(true);
    expect(view.parsed).toEqual({ id: "x", choices: [] });
  });

  it("unwraps legacy truncated-response stubs into a labeled preview", () => {
    const view = parseProviderResponse({ _truncated: true, _originalSize: 2048, _preview: '{"choices":[{"delta' });
    expect(view.kind).toBe("json");
    expect(view.parsed).toBeNull();
    expect(view.truncated).toBe(true);
    expect(view.looksLikeJson).toBe(true);
    expect(view.body).toBe('{"choices":[{"delta');
    expect(view.truncation).toEqual({ shown: 19, total: 2048, kind: "store" });
  });

  it("decodes legacy string previews that begin with a JSON quote", () => {
    const view = parseProviderResponse({ _truncated: true, _originalSize: 100, _preview: '"hello\\nworld' });
    expect(view.kind).toBe("json");
    expect(view.parsed).toBeNull();
    expect(view.looksLikeJson).toBe(false);
    expect(view.body).toBe("hello\nworld");
  });

  it("passes other stored objects through as JSON", () => {
    const view = parseProviderResponse({ id: "x", choices: [] });
    expect(view.kind).toBe("json");
    expect(view.complete).toBe(true);
    expect(view.parsed).toEqual({ id: "x", choices: [] });
    expect(view.raw).toBe('{"id":"x","choices":[]}');
  });

  it("keeps unrecognized text as raw text", () => {
    const view = parseProviderResponse("plain assistant prose, no frames");
    expect(view.kind).toBe("text");
    expect(view.parsed).toBeNull();
    expect(view.body).toBe("plain assistant prose, no frames");
  });

  it("never throws on malformed input", () => {
    expect(() => parseProviderResponse("data: {")).not.toThrow();
    expect(() => parseProviderResponse("")).not.toThrow();
    expect(() => parseProviderResponse(null)).not.toThrow();
  });
});

describe("jsonHighlight", () => {
  it("classifies keys, strings, numbers, literals and punctuation", () => {
    const tokens = tokenizeJson('{\n  "n": 12,\n  "ok": true,\n  "msg": "hi"\n}');
    expect(tokens.filter((t) => t.type === "key").map((t) => t.text)).toEqual(['"n"', '"ok"', '"msg"']);
    expect(tokens.some((t) => t.type === "number" && t.text === "12")).toBe(true);
    expect(tokens.some((t) => t.type === "literal" && t.text === "true")).toBe(true);
    expect(tokens.some((t) => t.type === "string" && t.text === '"hi"')).toBe(true);
    expect(tokens.map((t) => t.text).join("")).toBe('{\n  "n": 12,\n  "ok": true,\n  "msg": "hi"\n}');
  });

  it("decodes escapes for display without touching surrounding quotes", () => {
    expect(decodeJsonStringLiteral('"line1\\nline2 \\"q\\" \\u2603"')).toBe('"line1\nline2 "q" ☃"');
    expect(decodeJsonStringLiteral("not a literal")).toBe("not a literal");
  });
});
