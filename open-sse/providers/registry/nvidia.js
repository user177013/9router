export default {
  id: "nvidia",
  priority: 20,
  hasFree: true,
  alias: "nvidia",
  display: {
    name: "NVIDIA NIM",
    icon: "developer_board",
    color: "#76B900",
    textIcon: "NV",
    website: "https://developer.nvidia.com/nim",
    notice: {
      text: "Free access for NVIDIA Developer Program members (prototyping & testing).",
      apiKeyUrl: "https://build.nvidia.com/settings/api-keys",
    },
  },
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://integrate.api.nvidia.com/v1/chat/completions",
    validateUrl: "https://integrate.api.nvidia.com/v1/models",
    timeoutMs: 90000,
    quirks: {
      dropClientMetadata: true,
      forceNonEmptyContentModels: [
        "nvidia/nemotron-3.5-lightning-30b-a3b",
      ],
    },
  },
  models: [
    { id: "nvidia/nemotron-3.5-lightning-30b-a3b", name: "Nemotron 3.5 Lightning" },
    { id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B A3B" },
    { id: "stepfun-ai/step-5-preview", name: "Step 5 Preview" },
    { id: "thinkingmachines/inkling-2-mini", name: "Inkling 2 Mini" },
    { id: "thinkingmachines/inkling-2-small", name: "Inkling 2 Small" },
    { id: "nvidia/nemotron-3.5-super-vl-120b-a12b", name: "Nemotron 3.5 Super VL 120B" },
    { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "nvidia/nemotron-3.5-bolt-e4b", name: "Nemotron 3.5 Bolt" },
    { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", name: "Nemotron 3 Nano Omni" },
    { id: "nvidia/nemotron-3-ultra-550b-a55b", name: "Nemotron 3 Ultra" },
    { id: "poolside/laguna-xs-2.1", name: "Laguna XS 2.1" },
    { id: "meta/llama-guard-4-12b", name: "Llama Guard 4 12B" },
    { id: "nvidia/riva-translate-4b-instruct-v2", name: "Riva Translate 4B v2" },
    { id: "meta/llama-3.3-70b-instruct", name: "Llama 3.3 70B Instruct" },
    { id: "minimaxai/minimax-m2.7", name: "MiniMax M2.7" },
    { id: "minimaxai/minimax-m3", name: "MiniMax M3" },
    { id: "minimaxai/minimax-m3.1-flash", name: "MiniMax M3.1 Flash" },
    { id: "z-ai/glm-5.2", name: "GLM 5.2" },
    { id: "deepseek-ai/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "deepseek-ai/deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "moonshotai/kimi-k2.6", name: "Kimi K2.6" },
    // Preview GenAI image NIMs: sync JSON, artifacts[].base64 out. Edit is not
    // exposed (flux.2-klein-4b rejects `mode`), so neither declares edit.
    { id: "black-forest-labs/flux-3-image-klein", name: "FLUX.3 Image Klein", params: ["size"], kind: "image" },
    { id: "black-forest-labs/flux.2-klein-4b", name: "FLUX.2 Klein 4B", params: ["size"], kind: "image" },
    { id: "nvidia/nemotron-3.5-embed-8b", name: "Nemotron 3.5 Embed 8B", dimensions: 4096, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/nemotron-3.5-embed-1b", name: "Nemotron 3.5 Embed 1B", dimensions: 2048, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/nemotron-3-embed-1b", name: "Nemotron 3 Embed 1B", dimensions: 2048, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/nv-embedqa-mistral-7b-v2", name: "NV EmbedQA Mistral 7B v2", dimensions: 4096, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/embed-qa-4", name: "Embed QA 4", dimensions: 1024, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1", name: "Llama 3.2 Nemoretriever 1B VLM Embed v1", dimensions: 2048, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/llama-3.2-nv-embedqa-1b-v1", name: "Llama 3.2 NV EmbedQA 1B v1", dimensions: 2048, params: ["input_type"], kind: "embedding" },
    { id: "nvidia/nvclip", name: "NVCLIP", dimensions: 1024, kind: "embedding" },
    // Hosted Riva ASR: every NIM is published on its own NVCF function host
    // (`sttUrl`); the shared gateway has no /v1/audio/transcriptions route.
    // Riva requires `language` (or `model`) on every call, so each entry also
    // carries the locale its model card documents as the default.
    { id: "nvidia/parakeet-ctc-1.1b-asr", name: "Parakeet CTC 1.1B", params: ["language"], kind: "stt", defaultLanguage: "en-US", sttUrl: "https://1598d209-5e27-4d3c-8079-4751568b1081.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-tdt-0.6b-v2", name: "Parakeet TDT 0.6B v2", params: ["language"], kind: "stt", defaultLanguage: "en-US", sttUrl: "https://d3fe9151-442b-4204-a70d-5fcc597fd610.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-tdt-0.6b", name: "Parakeet TDT 0.6B (European locales)", params: ["language"], kind: "stt", defaultLanguage: "en-GB", sttUrl: "https://2b940e91-a70e-4483-a958-d50408b96589.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-ctc-0.6b-asr", name: "Parakeet CTC 0.6B", params: ["language"], kind: "stt", defaultLanguage: "en-US", sttUrl: "https://d8dd4e9b-fbf5-4fb0-9dba-8cf436c8d965.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-ctc-0.6b-zh-cn", name: "Parakeet CTC 0.6B (Mandarin)", params: ["language"], kind: "stt", defaultLanguage: "zh-CN", sttUrl: "https://9add5ef7-322e-47e0-ad7a-5653fb8d259b.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-ctc-0.6b-zh-tw", name: "Parakeet CTC 0.6B (Taiwanese)", params: ["language"], kind: "stt", defaultLanguage: "zh-TW", sttUrl: "https://8473f56d-51ef-473c-bb26-efd4f5def2bf.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-ctc-0.6b-es", name: "Parakeet CTC 0.6B (Spanish)", params: ["language"], kind: "stt", defaultLanguage: "es-US", sttUrl: "https://a9eeee8f-b509-4712-b19d-194361fa5f31.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-ctc-0.6b-vi", name: "Parakeet CTC 0.6B (Vietnamese)", params: ["language"], kind: "stt", defaultLanguage: "vi-VN", sttUrl: "https://f3dff2bb-99f9-403d-a5f1-f574a757deb0.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/parakeet-1.1b-rnnt-multilingual-asr", name: "Parakeet RNNT 1.1B Multilingual", params: ["language"], kind: "stt", defaultLanguage: "en-US", sttUrl: "https://71203149-d3b7-4460-8231-1be2543a1fca.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "nvidia/conformer-ctc-asr", name: "Conformer CTC (Spanish)", params: ["language"], kind: "stt", defaultLanguage: "es-US", sttUrl: "https://50124cf2-fb60-4a8c-9d25-d85b85199526.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions" },
    { id: "fastpitch", name: "FastPitch", kind: "tts" },
    { id: "tacotron2", name: "Tacotron2", kind: "tts" },
    // The provider alias is also "nvidia": keeping the id unprefixed avoids the
    // /v1/models prefix strip turning "nvidia/nvidia/..." routing ambiguous;
    // upstreamModelId carries the namespace the Decision API expects.
    { id: "nemotron-3.5-decision-8b", name: "Nemotron 3.5 Decision 8B", kind: "systemone", upstreamModelId: "nvidia/nemotron-3.5-decision-8b" },
  ],
  serviceKinds: ["llm","tts","embedding","stt","image","imageToText","systemone"],
  ttsConfig: {
    baseUrl: "https://integrate.api.nvidia.com/v1/audio/speech",
    authType: "apikey",
    authHeader: "bearer",
    format: "nvidia-tts",
  },
  embeddingConfig: { baseUrl: "https://integrate.api.nvidia.com/v1/embeddings", authType: "apikey", authHeader: "bearer" },
  imageConfig: { baseUrl: "https://ai.api.nvidia.com/v1/genai" },
  sttConfig: {
    baseUrl: "https://1598d209-5e27-4d3c-8079-4751568b1081.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions",
    authType: "apikey",
    authHeader: "bearer",
    format: "nvidia-asr",
  },
  // Decision API (noul/choice/score) served on NVIDIA's OpenAI-compatible host.
  systemoneConfig: {
    baseUrl: "https://integrate.api.nvidia.com/v1/systemone",
    path: "/v1/systemone",
    authType: "apikey",
    authHeader: "bearer",
  },
};
