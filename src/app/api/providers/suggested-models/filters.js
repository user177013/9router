import openCode from "open-sse/providers/registry/opencode.js";
import { PROVIDER_CAPABILITIES } from "open-sse/providers/capabilities.js";
import { normalizeNousFreeModels } from "open-sse/services/nous.js";

// Free OpenCode models that don't use the "-free" id suffix
const KNOWN_FREE_OPENCODE_MODELS = ["big-pickle"];

// Upstream returns "Model is unavailable" for this id (2026-09-02) — re-enable when fixed
const DEAD_FREE_OPENCODE_MODELS = new Set(["deepseek-v4-flash-free"]);

// Derive the CAPACITY_META booleans (vision / reasoning) from the live
// OpenCode catalog record so the dashboard can store real capabilities
// instead of assuming every model is multimodal. Returns {} when neither
// field is detectable so callers can spread it harmlessly.
function opencodeCaps(m) {
  const caps = {};
  const input = m?.modalities?.input;
  if (Array.isArray(input) && input.some((x) => String(x).startsWith("image/"))) caps.vision = true;
  if (m?.capabilities?.reasoning?.supported === true) caps.reasoning = true;
  return caps;
}

// Limits for an OpenCode Free model. A hand-verified PROVIDER_CAPABILITIES entry is
// the gateway's own number, so it wins over the live/saved catalog, which can be
// stale or omit limits entirely (catalog shapes vary: flat, nested under
// `capabilities`, or `limit.context`/`limit.output`). Returns {} when neither limit
// is known so callers can spread it unconditionally.
export function openCodeFreeLimits(id, model) {
  const verified = PROVIDER_CAPABILITIES[openCode.id]?.[id];
  const contextWindow = verified?.contextWindow ?? model?.contextLength ?? model?.capabilities?.contextWindow ?? model?.limit?.context;
  const maxOutput = verified?.maxOutput ?? model?.maxOutputTokens ?? model?.capabilities?.maxOutput ?? model?.limit?.output;
  return {
    ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 && { contextWindow }),
    ...(Number.isSafeInteger(maxOutput) && maxOutput > 0 && { maxOutput }),
  };
}

export const FILTERS = {
  "openrouter-free": (models) =>
    models
      .filter(
        (m) =>
          m.pricing?.prompt === "0" &&
          m.pricing?.completion === "0" &&
          m.context_length >= 200000
      )
      .map((m) => ({ id: m.id, name: m.name, contextLength: m.context_length }))
      .sort((a, b) => b.contextLength - a.contextLength),

  "opencode-free": (models) =>
    models
      .filter((m) => (m.id?.endsWith("-free") || KNOWN_FREE_OPENCODE_MODELS.includes(m.id)) && !DEAD_FREE_OPENCODE_MODELS.has(m.id))
      .map((m) => ({
        id: m.id,
        name: m.id,
        ...opencodeCaps(m),
      })),

  // Go subscription catalogue — every /models id is selectable; the endpoint lane
  // per model is resolved by the family regex (see open-sse/providers/models/helpers.js)
  "opencode-go": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => typeof m?.id === "string")
      .map((m) => ({
        id: m.id,
        name: m.id,
        ...opencodeCaps(m),
      })),

  // models.dev returns a large catalog; keep only mimo models
  "mimo-free": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => m.id?.startsWith("mimo") || m.name?.toLowerCase().includes("mimo"))
      .map((m) => ({ id: m.id, name: m.name || m.id })),

  // MiniMax Code (mcode) live catalog: {providers:[{providerId:"minimax",
  // config:{models:{<id>:{name, limit, modalities, thinking_config}}}}]} —
  // arrives wrapped in a single-element array (see route normalization).
  "minimax-code": (raw) => {
    const env = Array.isArray(raw) ? raw[0] : raw;
    const p = (Array.isArray(env?.providers) ? env.providers : []).find((x) => x?.providerId === "minimax");
    const ms = p?.config?.models;
    if (!ms || typeof ms !== "object") return [];
    return Object.entries(ms)
      .filter(([id, m]) => typeof id === "string" && id.trim() !== "" && m && typeof m === "object")
      .map(([id, m]) => ({ id, name: m?.name || id, contextLength: Number(m?.limit?.context) || undefined }))
      .sort((a, b) => (b.contextLength || 0) - (a.contextLength || 0));
  },

  "airforce-free": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => (m.tier === "free" || m.id?.endsWith(":free")) && m.supports_chat === true && (!m.media_type || m.media_type === "chat" || m.media_type === "text"))
      .map((m) => ({ id: m.id, name: m.name || m.id, contextLength: m.context_length }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),

  "nous-free": normalizeNousFreeModels,
};
