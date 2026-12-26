// Forced SSE→JSON (provider streams, client asked for JSON) must still record
// the raw upstream SSE and the model the provider reported. Before the fix this
// path saved neither, so Request Details showed an empty "Provider Response (Raw)".
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  appendRequestLog: vi.fn(async () => {}),
  trackPendingRequest: vi.fn(),
}));

import { saveRequestDetail } from "@/lib/usageDb.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const ACTUAL_MODEL = "anthropic/claude-sonnet-4-20250514";
const LOG = { line: vi.fn(), errorLine: vi.fn() };

function context(providerResponse, targetFormat = FORMATS.OPENAI) {
  return {
    providerResponse,
    provider: "kilocode",
    model: "kilo-auto/free",
    sourceFormat: FORMATS.OPENAI,
    targetFormat,
    body: { model: "kilo-auto/free", stream: false, messages: [{ role: "user", content: "hi" }] },
    stream: false,
    requestStartTime: Date.now() - 3,
    connectionId: "conn-1",
    apiKey: "sk-test",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    customToolNames: null,
    toolNameMap: null,
    appendLog: vi.fn(),
    reqTag: "forced-json",
    log: LOG,
    trackDone: vi.fn(),
  };
}

describe("forced SSE→JSON request details", () => {
  it("stores the raw chat SSE text and the upstream-reported model", async () => {
    saveRequestDetail.mockClear();
    const chunks = [
      { id: "gen-1", model: ACTUAL_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
      { id: "gen-1", model: ACTUAL_MODEL, choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] },
      { id: "gen-1", model: ACTUAL_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
    ];
    const raw = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    const providerResponse = new Response(raw, { status: 200, headers: { "Content-Type": "text/event-stream" } });

    const result = await handleForcedSSEToJson(context(providerResponse));
    expect(result.success).toBe(true);
    const body = await result.response.json();
    expect(body.choices[0].message.content).toBe("Hello");
    expect(body.model).toBe(ACTUAL_MODEL);

    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.providerResponse).toBe(raw);
    expect(detail.actualModel).toBe(ACTUAL_MODEL);
    expect(detail.model).toBe("kilo-auto/free");
    expect(detail.response.content).toBe("Hello");
  });

  it("stores the raw Responses SSE and model for a Responses-API upstream", async () => {
    saveRequestDetail.mockClear();
    const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    const raw = [
      event("response.created", { response: { id: "resp_1", created_at: 1700000000, model: ACTUAL_MODEL } }),
      event("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi there" }] },
      }),
      event("response.completed", { response: { status: "completed", usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } } }),
    ].join("");
    const providerResponse = new Response(raw, { status: 200, headers: { "Content-Type": "text/event-stream" } });

    const result = await handleForcedSSEToJson(context(providerResponse, FORMATS.OPENAI_RESPONSES));
    expect(result.success).toBe(true);
    expect(await result.response.json()).toMatchObject({ model: ACTUAL_MODEL });

    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.providerResponse).toBe(raw);
    expect(detail.actualModel).toBe(ACTUAL_MODEL);
    expect(detail.response.content).toBe("Hi there");
  });
});
