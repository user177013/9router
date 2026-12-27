// Pure parsing/aggregation for the "Provider Response (Raw)" drawer panel.
// Raw provider output is stored verbatim (SSE/NDJSON or JSON); this module folds
// stream frames back into one JSON response per wire format so the dashboard
// can show a readable payload instead of raw `data:` frames. Kept free of React
// so unit tests can import it directly (same pattern as tokenDisplay.js).

import { decodePartialJsonString } from "./jsonHighlight.js";

const STORE_TRUNCATION_RE = /\n?\[truncated: showing (\d+) of (\d+) chars\]\s*$/;
const CAPTURE_TRUNCATION_RE = /\n?\[truncated: captured (\d+) of (\d+) chars\]\s*$/;

const CLAUDE_EVENT_TYPES = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_stop",
]);

/**
 * Peel the persistence/capture truncation markers appended to stored payloads.
 * Preconditions: text is a string.
 * Postconditions: returns { body, truncation } where body is text without the
 *   trailing marker(s) and truncation is { shown, total, kind } or null.
 */
export function stripTruncationMarkers(text) {
  let body = text;
  let truncation = null;
  // The store marker can wrap an earlier capture marker, so peel both.
  for (let pass = 0; pass < 3; pass += 1) {
    const store = body.match(STORE_TRUNCATION_RE);
    if (store) {
      truncation = truncation || { shown: Number(store[1]), total: Number(store[2]), kind: "store" };
      body = body.slice(0, store.index);
      continue;
    }
    const capture = body.match(CAPTURE_TRUNCATION_RE);
    if (capture) {
      truncation = truncation || { shown: Number(capture[1]), total: Number(capture[2]), kind: "capture" };
      body = body.slice(0, capture.index);
      continue;
    }
    break;
  }
  return { body, truncation };
}

/**
 * Parse SSE text into dispatched frames.
 * Preconditions: text is a string.
 * Postconditions: frames in stream order; each frame has either `data`
 *   (parsed JSON), `done` (the [DONE] sentinel) or `unparsed` (payload was not
 *   JSON — e.g. a stream cut mid-frame). `unparsed` counts those frames.
 */
export function parseSSEFrames(text) {
  const frames = [];
  let unparsed = 0;
  let sawData = false;
  let eventName = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = null;
      return;
    }
    const payload = dataLines.join("\n").trim();
    const event = eventName;
    eventName = null;
    dataLines = [];
    if (!payload) return;
    if (payload === "[DONE]") {
      frames.push({ event, done: true });
      return;
    }
    try {
      frames.push({ event, data: JSON.parse(payload) });
    } catch {
      unparsed += 1;
      frames.push({ event, unparsed: true, raw: payload });
    }
  };

  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim() || eventName;
      continue;
    }
    if (line.startsWith("data:")) {
      sawData = true;
      dataLines.push(line.slice(5).trimStart());
    }
  }
  flush();
  return { frames, unparsed, sawData };
}

function isSseText(text) {
  return /^(?:data|event):/m.test(text);
}

function classifyFrame(frame) {
  const data = frame?.data;
  if (!data || typeof data !== "object") return null;
  if (CLAUDE_EVENT_TYPES.has(data.type) || frame.event === "message_start" || frame.event === "message_stop") {
    return "claude";
  }
  if (typeof data.type === "string" && data.type.startsWith("response.")) return "responses";
  if (Array.isArray(data.choices) || data.object === "chat.completion.chunk" || data.object === "chat.completion") {
    return "openai";
  }
  const gem = data.response && typeof data.response === "object" ? data.response : data;
  if (Array.isArray(gem.candidates) || gem.usageMetadata || data.usageMetadata) return "gemini";
  if (data.done === true && (data.message || data.prompt_eval_count !== undefined || data.eval_count !== undefined)) {
    return "ollama";
  }
  if (data.error) return "error";
  return null;
}

function detectStreamFormat(frames) {
  const counts = { claude: 0, responses: 0, gemini: 0, openai: 0, ollama: 0, error: 0 };
  for (const frame of frames) {
    const kind = classifyFrame(frame);
    if (kind) counts[kind] += 1;
  }
  if (counts.claude > 0) return "claude";
  if (counts.responses > 0) return "responses";
  if (counts.gemini > 0) return "gemini";
  if (counts.ollama > 0) return "ollama";
  if (counts.openai > 0) return "openai";
  if (counts.error > 0) return "error";
  return null;
}

function detectTerminator(frames) {
  for (const frame of frames) {
    if (frame.done) return true;
    const data = frame.data;
    if (!data || typeof data !== "object") continue;
    if (Array.isArray(data.choices) && data.choices.some((choice) => choice && choice.finish_reason)) return true;
    if (data.type === "message_stop" || frame.event === "message_stop") return true;
    if (
      data.type === "response.completed" ||
      data.type === "response.done" ||
      data.type === "response.failed" ||
      frame.event === "response.completed" ||
      frame.event === "response.done" ||
      frame.event === "response.failed"
    ) {
      return true;
    }
    const gem = data.response && typeof data.response === "object" ? data.response : data;
    if (Array.isArray(gem.candidates) && gem.candidates.some((candidate) => candidate && candidate.finishReason)) {
      return true;
    }
    if (data.done === true && (data.message || data.prompt_eval_count !== undefined || data.eval_count !== undefined)) {
      return true;
    }
  }
  return false;
}

function findError(frames) {
  for (const frame of frames) {
    const data = frame?.data;
    if (!data || typeof data !== "object") continue;
    if (data.error) return data.error;
    if (data.response && typeof data.response === "object" && data.response.error) return data.response.error;
    if (data.type === "error" || frame.event === "error") return data;
  }
  return null;
}

// Same max-merge used by the streaming usage tracker: providers that split
// usage across chunks (or repeat it per chunk) keep the meaningful totals.
function mergeUsageObjects(prev, next) {
  if (!prev || typeof prev !== "object") return next && typeof next === "object" ? { ...next } : prev;
  if (!next || typeof next !== "object") return prev;
  const merged = { ...prev };
  for (const [key, value] of Object.entries(next)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      merged[key] = Math.max(typeof merged[key] === "number" ? merged[key] : 0, value);
    } else if (value && typeof value === "object") {
      merged[key] = value;
    } else if (value !== undefined && (merged[key] === undefined || (typeof value === "string" && value))) {
      merged[key] = value;
    }
  }
  return merged;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("");
  if (value && typeof value === "object" && typeof value.text === "string") return value.text;
  return "";
}

function extractDeltaContent(delta) {
  let text = "";
  let thinking = "";
  if (typeof delta.content === "string") {
    text += delta.content;
  } else if (Array.isArray(delta.content)) {
    for (const part of delta.content) {
      if (typeof part === "string") {
        text += part;
      } else if (part?.type === "thinking") {
        thinking += textOf(part.thinking);
      } else if (typeof part?.text === "string") {
        text += part.text;
      }
    }
  }
  return { text, thinking };
}

function extractDeltaReasoning(delta) {
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta.reasoning === "string" && delta.reasoning) return delta.reasoning;
  if (Array.isArray(delta.reasoning_details)) {
    return delta.reasoning_details
      .map((detail) => {
        if (typeof detail === "string") return detail;
        if (typeof detail?.text === "string") return detail.text;
        if (typeof detail?.content === "string") return detail.content;
        return "";
      })
      .join("");
  }
  return "";
}

function aggregateOpenAIChat(frames, { fallbackModel, error }) {
  const choices = new Map();
  let id;
  let created;
  let model;
  let provider;
  let systemFingerprint;
  let serviceTier;
  let usage = null;
  let sawChoices = false;

  for (const frame of frames) {
    const chunk = frame?.data;
    if (!chunk || typeof chunk !== "object" || chunk.error) continue;
    if (chunk.id && !id) id = chunk.id;
    if (chunk.created !== undefined && created === undefined) created = chunk.created;
    if (chunk.model && !model) model = chunk.model;
    if (chunk.provider && !provider) provider = chunk.provider;
    if (chunk.system_fingerprint && !systemFingerprint) systemFingerprint = chunk.system_fingerprint;
    if (chunk.service_tier && !serviceTier) serviceTier = chunk.service_tier;
    if (chunk.usage && typeof chunk.usage === "object" && Object.keys(chunk.usage).length > 0) {
      usage = mergeUsageObjects(usage, chunk.usage);
    }

    for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
      if (!choice || typeof choice !== "object") continue;
      sawChoices = true;
      const index = Number.isInteger(choice.index) ? choice.index : 0;
      let state = choices.get(index);
      if (!state) {
        state = {
          index,
          role: "assistant",
          content: "",
          reasoning: "",
          toolCalls: new Map(),
          functionCall: null,
          finishReason: null,
          logprobs: null,
        };
        choices.set(index, state);
      }

      const delta = choice.delta && typeof choice.delta === "object"
        ? choice.delta
        : (choice.message && typeof choice.message === "object" ? choice.message : null);
      if (delta) {
        if (typeof delta.role === "string" && delta.role) state.role = delta.role;
        const { text, thinking } = extractDeltaContent(delta);
        if (text) state.content += text;
        if (thinking) state.reasoning += thinking;
        const reasoning = extractDeltaReasoning(delta);
        if (reasoning) state.reasoning += reasoning;

        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            if (!call || typeof call !== "object") continue;
            const callIndex = Number.isInteger(call.index) ? call.index : 0;
            let entry = state.toolCalls.get(callIndex);
            if (!entry) {
              entry = { type: "function", function: { name: "", arguments: "" } };
              state.toolCalls.set(callIndex, entry);
            }
            if (typeof call.id === "string" && call.id) entry.id = call.id;
            if (typeof call.type === "string" && call.type) entry.type = call.type;
            if (call.function && typeof call.function === "object") {
              if (typeof call.function.name === "string") entry.function.name += call.function.name;
              if (typeof call.function.arguments === "string") entry.function.arguments += call.function.arguments;
            }
          }
        }
        if (delta.function_call && typeof delta.function_call === "object") {
          if (!state.functionCall) state.functionCall = { name: "", arguments: "" };
          if (typeof delta.function_call.name === "string") state.functionCall.name += delta.function_call.name;
          if (typeof delta.function_call.arguments === "string") state.functionCall.arguments += delta.function_call.arguments;
        }
      }

      if (choice.finish_reason) state.finishReason = choice.finish_reason;
      if (choice.logprobs != null && state.logprobs == null) state.logprobs = choice.logprobs;
    }
  }

  if (!sawChoices && !usage && !id && !model) return null;

  const result = { object: "chat.completion" };
  if (id) result.id = id;
  if (created !== undefined) result.created = created;
  if (model || fallbackModel) result.model = model || fallbackModel;
  if (provider) result.provider = provider;
  if (systemFingerprint) result.system_fingerprint = systemFingerprint;
  if (serviceTier) result.service_tier = serviceTier;
  result.choices = [...choices.values()]
    .sort((a, b) => a.index - b.index)
    .map((state) => {
      const toolCalls = [...state.toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, call]) => call);
      const message = {
        role: state.role || "assistant",
        content: state.content || (toolCalls.length > 0 || state.functionCall ? null : ""),
      };
      if (state.reasoning) message.reasoning_content = state.reasoning;
      if (toolCalls.length > 0) message.tool_calls = toolCalls;
      if (state.functionCall) message.function_call = state.functionCall;
      const choice = { index: state.index, message, finish_reason: state.finishReason ?? null };
      if (state.logprobs != null) choice.logprobs = state.logprobs;
      return choice;
    });
  if (usage) result.usage = usage;
  if (error) result.error = error;
  return result;
}

function aggregateClaude(frames) {
  let message = null;
  const blocks = new Map();
  const partialJson = new Map();

  for (const frame of frames) {
    const data = frame?.data;
    if (!data || typeof data !== "object" || data.error) continue;
    const type = data.type || frame.event;
    if (type === "message_start") {
      const source = data.message || {};
      message = {
        id: source.id,
        type: "message",
        role: source.role || "assistant",
        model: source.model,
        content: Array.isArray(source.content) ? [...source.content] : [],
        stop_reason: source.stop_reason ?? null,
        stop_sequence: source.stop_sequence ?? null,
        usage: source.usage && typeof source.usage === "object" ? { ...source.usage } : {},
      };
    } else if (type === "content_block_start") {
      const index = Number.isInteger(data.index) ? data.index : blocks.size;
      const block = { ...(data.content_block || {}) };
      blocks.set(index, block);
      if (block.type === "tool_use") partialJson.set(index, "");
    } else if (type === "content_block_delta") {
      const index = Number.isInteger(data.index) ? data.index : 0;
      let block = blocks.get(index);
      if (!block) {
        block = { type: "text", text: "" };
        blocks.set(index, block);
      }
      const delta = data.delta || {};
      if (typeof delta.text === "string") block.text = (block.text || "") + delta.text;
      if (typeof delta.thinking === "string") block.thinking = (block.thinking || "") + delta.thinking;
      if (typeof delta.signature === "string") block.signature = (block.signature || "") + delta.signature;
      if (typeof delta.partial_json === "string") {
        partialJson.set(index, (partialJson.get(index) || "") + delta.partial_json);
      }
    } else if (type === "content_block_stop") {
      const index = Number.isInteger(data.index) ? data.index : 0;
      const block = blocks.get(index);
      const rawJson = partialJson.get(index);
      if (block && block.type === "tool_use" && rawJson) {
        try {
          block.input = JSON.parse(rawJson);
        } catch {
          block.input = rawJson;
        }
      }
    } else if (type === "message_delta" && message) {
      if (data.delta?.stop_reason) message.stop_reason = data.delta.stop_reason;
      if (data.delta?.stop_sequence !== undefined) message.stop_sequence = data.delta.stop_sequence;
      if (data.usage && typeof data.usage === "object") {
        message.usage = mergeUsageObjects(message.usage, data.usage);
      }
    }
  }

  if (!message && blocks.size === 0) return null;
  const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  if (!message) return { type: "message", role: "assistant", content };
  message.content = content.length > 0 ? content : message.content;
  if (message.usage && Object.keys(message.usage).length === 0) delete message.usage;
  return message;
}

function aggregateResponses(frames) {
  let created = null;
  let completed = null;
  const outputItems = new Map();
  const textDeltas = new Map();

  for (const frame of frames) {
    const data = frame?.data;
    if (!data || typeof data !== "object" || data.error) continue;
    const type = data.type || frame.event;
    if (type === "response.created" || type === "response.in_progress") {
      if (data.response && !created) created = data.response;
    } else if (type === "response.output_item.done") {
      if (data.item) {
        const index = Number.isInteger(data.output_index) ? data.output_index : outputItems.size;
        outputItems.set(index, data.item);
      }
    } else if (type === "response.output_text.delta") {
      const index = Number.isInteger(data.output_index) ? data.output_index : 0;
      const delta = typeof data.delta === "string" ? data.delta : "";
      textDeltas.set(index, (textDeltas.get(index) || "") + delta);
    } else if (type === "response.completed" || type === "response.done" || type === "response.failed") {
      if (data.response) completed = data.response;
    }
  }

  if (completed) return completed;

  const hasItems = outputItems.size > 0;
  const hasText = textDeltas.size > 0;
  if (!created && !hasItems && !hasText) return null;

  const response = created ? { ...created } : { object: "response", status: "in_progress" };
  if (hasItems) {
    response.output = [...outputItems.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  } else if (hasText) {
    const text = [...textDeltas.entries()].sort((a, b) => a[0] - b[0]).map(([, part]) => part).join("");
    response.output = [
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ];
  }
  return response;
}

function aggregateGemini(frames) {
  const candidates = new Map();
  let usageMetadata = null;
  let modelVersion;
  let responseId;
  let promptFeedback;

  for (const frame of frames) {
    const data = frame?.data;
    if (!data || typeof data !== "object" || data.error) continue;
    const payload = data.response && typeof data.response === "object" ? data.response : data;
    if (payload.modelVersion && !modelVersion) modelVersion = payload.modelVersion;
    if (payload.responseId && !responseId) responseId = payload.responseId;
    if (payload.promptFeedback && !promptFeedback) promptFeedback = payload.promptFeedback;
    if (payload.usageMetadata && typeof payload.usageMetadata === "object") {
      usageMetadata = mergeUsageObjects(usageMetadata, payload.usageMetadata);
    }

    for (const candidate of Array.isArray(payload.candidates) ? payload.candidates : []) {
      if (!candidate || typeof candidate !== "object") continue;
      const index = Number.isInteger(candidate.index) ? candidate.index : 0;
      let state = candidates.get(index);
      if (!state) {
        state = { index, content: { role: "model", parts: [] } };
        candidates.set(index, state);
      }
      for (const part of Array.isArray(candidate.content?.parts) ? candidate.content.parts : []) {
        if (!part || typeof part !== "object") continue;
        const last = state.content.parts[state.content.parts.length - 1];
        const mergeable = typeof part.text === "string"
          && last
          && typeof last.text === "string"
          && Boolean(last.thought) === Boolean(part.thought);
        if (mergeable) last.text += part.text;
        else state.content.parts.push({ ...part });
      }
      if (candidate.finishReason) state.finishReason = candidate.finishReason;
      if (candidate.safetyRatings) state.safetyRatings = candidate.safetyRatings;
    }
  }

  if (candidates.size === 0 && !promptFeedback && !usageMetadata && !modelVersion && !responseId) return null;
  const result = { candidates: [...candidates.values()].sort((a, b) => a.index - b.index) };
  if (responseId) result.responseId = responseId;
  if (modelVersion) result.modelVersion = modelVersion;
  if (usageMetadata) result.usageMetadata = usageMetadata;
  if (promptFeedback) result.promptFeedback = promptFeedback;
  return result;
}

function aggregateOllama(frames) {
  let model;
  let createdAt;
  let content = "";
  let thinking = "";
  let role = "assistant";
  let finalChunk = null;

  for (const frame of frames) {
    const data = frame?.data;
    if (!data || typeof data !== "object" || data.error) continue;
    if (data.model && !model) model = data.model;
    if (data.created_at && !createdAt) createdAt = data.created_at;
    if (data.message && typeof data.message === "object") {
      if (data.message.role) role = data.message.role;
      if (typeof data.message.content === "string") content += data.message.content;
      if (typeof data.message.thinking === "string") thinking += data.message.thinking;
    } else if (typeof data.response === "string") {
      content += data.response;
    }
    if (data.done === true) finalChunk = data;
  }

  if (!finalChunk && !content && !model) return null;
  const result = {};
  if (model) result.model = model;
  if (createdAt) result.created_at = createdAt;
  result.message = { role, content };
  if (thinking) result.message.thinking = thinking;
  if (finalChunk) {
    for (const [key, value] of Object.entries(finalChunk)) {
      if (key === "message" || key === "response") continue;
      result[key] = value;
    }
  }
  return result;
}

function aggregateFrames(frames, format, options) {
  if (!format) return null;
  const error = findError(frames);
  let parsed = null;
  if (format === "openai") parsed = aggregateOpenAIChat(frames, { ...options, error });
  else if (format === "claude") parsed = aggregateClaude(frames);
  else if (format === "responses") parsed = aggregateResponses(frames);
  else if (format === "gemini") parsed = aggregateGemini(frames);
  else if (format === "ollama") parsed = aggregateOllama(frames);

  if (parsed && error && parsed.error === undefined) parsed.error = error;
  if (!parsed && error) return { error };
  return parsed;
}

/**
 * Turn a stored provider response into a displayable model.
 * Preconditions: raw is the persisted providerResponse value (string, object,
 *   or nullish).
 * Postconditions: returns { kind, format, complete, truncated, truncation,
 *   frames, parsed, raw, body, looksLikeJson }:
 *   - kind "stream": SSE/NDJSON frames were found; `parsed` is the folded JSON
 *     (possibly partial when `complete` is false);
 *   - kind "json": plain JSON payload; `parsed` is that value;
 *   - kind "text": unrecognized/partial text; `parsed` is null.
 *   complete is true only when a terminator was seen, no truncation marker
 *   exists and every frame parsed. Never throws on malformed input.
 */
export function parseProviderResponse(raw, { fallbackModel = null } = {}) {
  if (raw === null || raw === undefined || raw === "") {
    return {
      kind: "empty", format: null, complete: false, truncated: false, truncation: null,
      frames: 0, parsed: null, raw: raw ?? "", body: "", looksLikeJson: false,
    };
  }
  if (typeof raw !== "string") {
    // Legacy rows stored oversized payloads as { _truncated, _originalSize, _preview }.
    if (raw && typeof raw === "object" && raw._truncated === true && typeof raw._preview === "string") {
      const preview = raw._preview;
      const previewTrim = preview.trimStart();
      const isStringPreview = previewTrim.startsWith('"');
      const body = isStringPreview ? decodePartialJsonString(previewTrim) : preview;
      const numericTotal = Number(raw._originalSize);
      const total = Number.isFinite(numericTotal) && numericTotal > 0 ? numericTotal : preview.length;
      return {
        kind: "json", format: null, complete: false, truncated: true,
        truncation: { shown: preview.length, total, kind: "store" },
        frames: 0, parsed: null, raw: preview, body,
        looksLikeJson: !isStringPreview && (previewTrim.startsWith("{") || previewTrim.startsWith("[")),
      };
    }
    const text = JSON.stringify(raw);
    return {
      kind: "json", format: null, complete: true, truncated: false, truncation: null,
      frames: 0, parsed: raw, raw: text, body: text, looksLikeJson: true,
    };
  }

  const { body, truncation } = stripTruncationMarkers(raw);
  const truncated = Boolean(truncation);
  const trimmed = body.trim();
  const base = { truncated, truncation, raw, body };

  if (!trimmed) {
    return { ...base, kind: "text", format: null, complete: !truncated, frames: 0, parsed: null, looksLikeJson: false };
  }

  const looksLikeJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksLikeJson && !isSseText(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      return { ...base, kind: "json", format: null, complete: true, frames: 0, parsed, looksLikeJson: true };
    } catch {
      // NDJSON or a truncated JSON body: fall through.
    }
  }

  const ndjsonLines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
  if (ndjsonLines.length > 0 && ndjsonLines.every((line) => line.startsWith("{") || line.startsWith("["))) {
    const frames = [];
    let unparsed = 0;
    for (const line of ndjsonLines) {
      try {
        frames.push({ data: JSON.parse(line) });
      } catch {
        unparsed += 1;
      }
    }
    if (frames.length > 0) {
      const format = detectStreamFormat(frames);
      const parsed = aggregateFrames(frames, format, { fallbackModel });
      if (parsed) {
        const complete = detectTerminator(frames) && !truncated && unparsed === 0;
        return { ...base, kind: "stream", format, complete, frames: frames.length, parsed, looksLikeJson: false };
      }
    }
  }

  if (isSseText(trimmed)) {
    const { frames, unparsed, sawData } = parseSSEFrames(body);
    if (sawData || frames.length > 0) {
      const format = detectStreamFormat(frames);
      const parsed = aggregateFrames(frames, format, { fallbackModel });
      if (parsed) {
        const complete = detectTerminator(frames) && !truncated && unparsed === 0;
        const dataFrames = frames.filter((frame) => frame.data !== undefined).length;
        return { ...base, kind: "stream", format, complete, frames: dataFrames, parsed, looksLikeJson: false };
      }
    }
  }

  return { ...base, kind: "text", format: null, complete: !truncated, frames: 0, parsed: null, looksLikeJson };
}
