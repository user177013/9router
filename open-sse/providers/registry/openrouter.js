export default {
  id: "openrouter",
  priority: 10,
  hasFree: true,
  alias: "openrouter",
  display: {
    name: "OpenRouter",
    icon: "router",
    color: "#F97316",
    textIcon: "OR",
    website: "https://openrouter.ai",
    notice: {
      text: "Free tier: 27+ free models, no credit card needed, 200 req/day. After  0 credit: 1,000 req/day.",
      apiKeyUrl: "https://openrouter.ai/settings/keys",
    },
  },
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    thinkingReplay: { preserveDetails: true },
    baseUrl: "https://openrouter.ai/api/v1/chat/completions",
    thinkingFormat: "openai",
    headers: {
      "HTTP-Referer": "https://endpoint-proxy.local",
      "X-Title": "Endpoint Proxy",
    },
    // OpenRouter's shared-pool "Provider returned error" 429 is transient (admission
    // queue timeout with a retry_after_seconds hint). Retried in-place by
    // OpenRouterExecutor.computeRetryDelay; hard quota/credit 429s are vetoed there
    // and fall through to account rotation / combo fallback.
    retry: {
      429: { attempts: 3 },
    },
  },
  models: [
    { id: "openai/text-embedding-3-large", name: "OpenAI Text Embedding 3 Large", kind: "embedding" },
    { id: "openai/text-embedding-3-small", name: "OpenAI Text Embedding 3 Small", kind: "embedding" },
    { id: "openai/text-embedding-ada-002", name: "OpenAI Text Embedding Ada 002", kind: "embedding" },
    { id: "qwen/qwen3-embedding-8b", name: "Qwen3 Embedding 8B", kind: "embedding" },
    { id: "perplexity/pplx-embed-v1-4b", name: "Perplexity Embed V1 4B", kind: "embedding" },
    { id: "perplexity/pplx-embed-v1-0.6b", name: "Perplexity Embed V1 0.6B", kind: "embedding" },
    { id: "nvidia/llama-nemotron-embed-vl-1b-v2:free", name: "NVIDIA Nemotron Embed VL 1B V2 (Free)", kind: "embedding" },
    { id: "elevenlabs/eleven-v4-turbo", name: "Eleven v4 Turbo (via OpenRouter)", kind: "tts" },
    { id: "fish-audio/drama-3", name: "Fish Audio Drama 3 (via OpenRouter)", kind: "tts" },
    { id: "openai/gpt-4o-mini-tts", name: "GPT-4o Mini TTS", kind: "tts" },
    { id: "openai/tts-1-hd", name: "TTS-1 HD", kind: "tts" },
    { id: "openai/tts-1", name: "TTS-1", kind: "tts" },
    { id: "openai/dall-e-3", name: "DALL-E 3 (via OpenRouter)", params: ["size","quality","style","response_format"], kind: "image" },
    { id: "openai/gpt-image-1", name: "GPT Image 1 (via OpenRouter)", params: ["n","size","quality","response_format"], kind: "image" },
    { id: "google/imagen-3.0-generate-002", name: "Imagen 3 (via OpenRouter)", params: ["n","size"], kind: "image" },
    { id: "black-forest-labs/FLUX.1-schnell", name: "FLUX.1 Schnell (via OpenRouter)", params: ["n","size"], kind: "image" },
    { id: "google/veo-3.1", name: "Veo 3.1 (via OpenRouter)", params: ["duration","aspect_ratio","resolution"], kind: "video" },
    { id: "openai/sora-2-pro", name: "Sora 2 Pro (via OpenRouter)", params: ["duration","aspect_ratio","resolution"], kind: "video" },
    { id: "bytedance/seedance-2.0", name: "Seedance 2.0 (via OpenRouter)", params: ["duration","aspect_ratio","resolution"], kind: "video" },
    // Decision (System One) models. Seed only: OpenRouter's live list comes from
    // /api/v1/models?output_modalities=decisions (see modelCatalog discovery);
    // the default /models listing omits every decisions entry.
    { id: "typesafe/jev-1.13", name: "Jev 1.13", kind: "systemone" },
    { id: "~typesafe/jev-latest", name: "Jev Latest", kind: "systemone" },
    { id: "google/gemini-decision-2", name: "Gemini Decision 2", kind: "systemone" },
    { id: "cloudflare/clef-2", name: "Clef 2", kind: "systemone" },
    { id: "liquid/d1.3", name: "Liquid D1.3", kind: "systemone" },
    { id: "perplexity/guardian-1-decider", name: "Guardian 1 Decider", kind: "systemone" },
    { id: "nvidia/nemotron-3.5-decision-8b:free", name: "Nemotron 3.5 Decision 8B (Free)", kind: "systemone" },
    { id: "langchain/raven-1:free", name: "Raven 1 (Free)", kind: "systemone" },
    { id: "perplexity/pplx-decider-v1.3:free", name: "PPLX Decider V1.3 (Free)", kind: "systemone" },
  ],
  serviceKinds: ["llm","embedding","tts","imageToText","video","systemone"],
  // Decisions API. /api/v1/systemone is the TypeSafe-SDK compat path and only
  // accepts judgment questions (noul/choice/score/box); /api/v1/decisions is the
  // canonical endpoint and also serves multi_choice and the extract_* value types.
  // Docs: https://openrouter.ai/docs/guides/features/decisions
  systemoneConfig: {
    baseUrl: "https://openrouter.ai/api/v1/decisions",
    path: "/api/v1/decisions",
    headers: {"HTTP-Referer":"https://endpoint-proxy.local","X-Title":"Endpoint Proxy"},
  },
  ttsConfig: {
    baseUrl: "https://openrouter.ai/api/v1/audio/speech",
    defaultModel: "openai/gpt-4o-mini-tts",
    headers: {"HTTP-Referer":"https://endpoint-proxy.local","X-Title":"Endpoint Proxy"},
  },
  embeddingConfig: {
    baseUrl: "https://openrouter.ai/api/v1/embeddings",
    authType: "apikey",
    authHeader: "bearer",
    headers: {"HTTP-Referer":"https://endpoint-proxy.local","X-Title":"Endpoint Proxy"},
  },
  imageConfig: {
    baseUrl: "https://openrouter.ai/api/v1/images/generations",
    headers: {"HTTP-Referer":"https://endpoint-proxy.local","X-Title":"Endpoint Proxy"},
  },
  // Async video jobs (POST /videos → { id, status }, GET /videos/{id} polls).
  // Docs: https://openrouter.ai/docs/api/api-reference/videos
  videoConfig: {
    baseUrl: "https://openrouter.ai/api/v1/videos",
    headers: {"HTTP-Referer":"https://endpoint-proxy.local","X-Title":"Endpoint Proxy"},
  },
  modelsFetcher: { url: "https://openrouter.ai/api/v1/models", type: "openrouter-free" },
  passthroughModels: true,
  features: { usage: true, usageApikey: true },
};
