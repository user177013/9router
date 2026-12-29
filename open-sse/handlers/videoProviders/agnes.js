// Agnes AI video jobs — https://wiki.agnes-ai.com/en/docs/agnes-video-2-5
//
// Two wire differences from the xAI shape 9Router speaks:
//   • Creation POSTs JSON to `/v1/videos` (no `/generations` suffix).
//   • Polling is `GET {origin}/agnesapi?video_id=…&model_name=…` (no `/v1`).
//     `model_name` is required for keyframe/reference jobs, but the gateway's
//     GET /v1/videos/{id} carries no model — so the job id returned on create
//     base64url-encodes `{ v: video_id, m: model }` (same trick as Vertex).
//     A raw video_id is still accepted and polled without `model_name`, which is
//     valid for text-mode tasks.
//
// Create responses gain `request_id`/`id` in the xAI-ish job shape, and a
// completed poll mirrors Agnes's top-level `url` into `video.url` / `videos[]`.
const MODEL_RE = /^[A-Za-z0-9._-]+$/;
const ID_RE = /^[A-Za-z0-9._-]+$/;
const RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const RATIO_VALUES = { "21:9": 21 / 9, "16:9": 16 / 9, "4:3": 4 / 3, "1:1": 1, "3:4": 3 / 4, "9:16": 9 / 16 };
const DEFAULT_RATIO = "16:9";

// Per-model wire limits from the docs. Unknown (newer passthrough) ids inherit
// the 2.5 profile instead of being rejected.
const MODEL_SPECS = {
  "agnes-video-2.5": {
    modes: ["text", "keyframe", "reference"],
    sizes: ["720P", "1080P", "1K", "2K"],
    defaultSize: "720P",
    defaultSeconds: "5",
    secondRange: [4, 12],
    maxImages: 8,
    maxAudios: 3,
    maxVideos: 1,
    maxMedia: 12,
  },
  "agnes-video-2.5-flash": {
    modes: ["text", "keyframe", "reference"],
    sizes: ["720P"],
    defaultSize: "720P",
    defaultSeconds: "5",
    secondRange: [4, 12],
    maxImages: 5,
    maxAudios: 3,
    maxVideos: 0,
    maxMedia: 12,
  },
  "agnes-video-3.0-preview": {
    modes: ["text"],
    sizes: ["1080P"],
    defaultSize: "1080P",
    defaultSeconds: null,
    secondRange: null,
    maxImages: 0,
    maxAudios: 0,
    maxVideos: 0,
    maxMedia: 0,
  },
};
const DEFAULT_SPEC = MODEL_SPECS["agnes-video-2.5"];

const isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

const encodeJobId = (videoId, model) =>
  Buffer.from(JSON.stringify({ v: videoId, m: model }), "utf8").toString("base64url");

/**
 * Decode a job id produced by encodeJobId, or fall back to a raw video_id.
 * Postcondition: returns { videoId, model } (model null for raw ids), or null
 * when the id contains characters that cannot be a safe query value.
 */
function decodeJobId(id) {
  const raw = String(id ?? "");
  if (!raw || raw.length > 1024) return null;
  if (/^[A-Za-z0-9_-]+$/.test(raw)) {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    // Buffer silently drops invalid base64url chars, so require a byte-exact round trip.
    if (Buffer.from(decoded, "utf8").toString("base64url") === raw) {
      try {
        const parsed = JSON.parse(decoded);
        if (typeof parsed?.v === "string" && ID_RE.test(parsed.v)
          && typeof parsed?.m === "string" && MODEL_RE.test(parsed.m)) {
          return { videoId: parsed.v, model: parsed.m };
        }
      } catch { /* not our encoding — fall through to a raw id */ }
    }
  }
  return ID_RE.test(raw) ? { videoId: raw, model: null } : null;
}

function queryEndpoint(config) {
  if (isNonEmptyString(config?.queryUrl)) return config.queryUrl.replace(/\/$/, "");
  try {
    return `${new URL(config?.baseUrl).origin}/agnesapi`;
  } catch {
    return "https://apihub.agnes-ai.com/agnesapi";
  }
}

function mediaUrl(value) {
  if (isNonEmptyString(value)) return value.trim();
  if (value && typeof value === "object" && isNonEmptyString(value.url)) return value.url.trim();
  return null;
}

function imageList(value) {
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  // A single string may carry multiple URLs separated by whitespace/newlines
  // (the dashboard text field); commas are left alone so data URIs stay intact.
  const expanded = items.flatMap((item) =>
    typeof item === "string" ? item.split(/\s+/).filter(Boolean) : [item]
  );
  return expanded.map(mediaUrl).filter(Boolean);
}

function videoList(value) {
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  const out = [];
  for (const item of items) {
    if (isNonEmptyString(item)) {
      out.push({ url: item.trim() });
      continue;
    }
    if (!item || typeof item !== "object" || !isNonEmptyString(item.url)) continue;
    const entry = { url: item.url.trim() };
    const start = Number(item.start_seconds);
    if (Number.isFinite(start) && start >= 0) entry.start_seconds = start;
    if (typeof item.require_audio === "boolean") entry.require_audio = item.require_audio;
    out.push(entry);
  }
  return out;
}

function nearestRatio(width, height) {
  const value = width / height;
  let best = DEFAULT_RATIO;
  let bestDelta = Infinity;
  for (const ratio of RATIOS) {
    const delta = Math.abs(Math.log(value / RATIO_VALUES[ratio]));
    if (delta < bestDelta) {
      bestDelta = delta;
      best = ratio;
    }
  }
  return best;
}

function tierFromPixels(width, height) {
  if (width === height) return width <= 1024 ? "1K" : width <= 1920 ? "1080P" : "2K";
  const long = Math.max(width, height);
  if (long <= 1366) return "720P";
  if (long <= 1920) return "1080P";
  return "2K";
}

/**
 * Map a requested size onto the model's supported tiers. Agnes rejects `auto`
 * and pixel dimensions, so those are converted to a tier (and a matching ratio).
 */
function resolveSize(spec, rawSize) {
  const size = typeof rawSize === "string" ? rawSize.trim() : "";
  const upper = size.toUpperCase();
  if (upper && spec.sizes.includes(upper)) return { size: upper, ratio: null };
  const pixels = upper.match(/^(\d+)\s*[X×]\s*(\d+)$/);
  if (pixels) {
    const width = Number(pixels[1]);
    const height = Number(pixels[2]);
    if (width > 0 && height > 0) {
      const tier = tierFromPixels(width, height);
      return {
        size: spec.sizes.includes(tier) ? tier : spec.defaultSize,
        ratio: nearestRatio(width, height),
      };
    }
  }
  return { size: spec.defaultSize, ratio: null };
}

function resolveRatio(explicit, fromPixels) {
  const value = isNonEmptyString(explicit) ? explicit.trim() : "";
  if (RATIOS.includes(value)) return value;
  return fromPixels || DEFAULT_RATIO;
}

function resolveSeconds(spec, raw) {
  if (raw === undefined || raw === null || raw === "") return spec.defaultSeconds;
  const n = Number(raw);
  if (!Number.isFinite(n)) return spec.defaultSeconds;
  let seconds = Math.round(n);
  if (spec.secondRange) {
    const [min, max] = spec.secondRange;
    seconds = Math.min(max, Math.max(min, seconds));
  }
  return seconds >= 1 ? String(seconds) : spec.defaultSeconds;
}

function inferMode(body, hasFrames, hasReferenceMedia) {
  const explicit = isNonEmptyString(body.mode) ? body.mode.trim().toLowerCase() : "";
  if (explicit === "text" || explicit === "keyframe" || explicit === "reference") return explicit;
  // Keyframe wins when both shapes are present: `image` is the common
  // image-to-video convention and should not silently become a reference.
  if (hasFrames) return "keyframe";
  return hasReferenceMedia ? "reference" : "text";
}

/**
 * Normalize a client video body onto the Agnes wire shape.
 * Precondition: `input` is a parsed JSON object.
 * Postcondition: returns { body } containing only documented Agnes fields, or
 * { error } for requests the upstream would reject before billing.
 */
function buildCreateBody(input) {
  const model = isNonEmptyString(input.model) ? input.model.trim().replace(/^agnes\//, "") : "";
  if (!MODEL_RE.test(model)) return { error: "Agnes video requires a valid model id" };
  if (!isNonEmptyString(input.prompt)) return { error: "Agnes video requires a prompt" };

  const spec = MODEL_SPECS[model] || DEFAULT_SPEC;
  const firstFrame = imageList(input.first_frame ?? input.firstFrame ?? input.image ?? input.image_url ?? input.start_image)[0] || null;
  const lastFrame = imageList(input.last_frame ?? input.lastFrame ?? input.end_image)[0] || null;
  const reference = {
    images: imageList(input.images),
    audios: imageList(input.audios),
    videos: videoList(input.videos),
  };
  const hasReferenceMedia = reference.images.length > 0 || reference.audios.length > 0 || reference.videos.length > 0;

  const mode = inferMode(input, Boolean(firstFrame || lastFrame), hasReferenceMedia);
  if (!spec.modes.includes(mode)) {
    return { error: `${model} supports ${spec.modes.join("/")} mode only` };
  }

  const { size, ratio: pixelRatio } = resolveSize(spec, input.size ?? input.resolution);
  const out = {
    model,
    prompt: input.prompt,
    mode,
    size,
    aspect_ratio: resolveRatio(input.aspect_ratio ?? input.ratio, pixelRatio),
  };
  const seconds = resolveSeconds(spec, input.seconds ?? input.duration);
  if (seconds) out.seconds = seconds;
  const seed = Number(input.seed);
  if (input.seed !== undefined && input.seed !== null && input.seed !== "" && Number.isFinite(seed)) {
    out.seed = Math.trunc(seed);
  }
  // Everything else (width/height/fps/quality/num_frames/num_inference_steps,
  // n > 1, and media fields that conflict with the mode) is dropped by building
  // the payload explicitly.

  if (mode === "text") return { body: out };

  if (mode === "keyframe") {
    if (!firstFrame && !lastFrame) {
      return { error: "keyframe mode requires first_frame or last_frame" };
    }
    if (firstFrame) out.first_frame = firstFrame;
    if (lastFrame) out.last_frame = lastFrame;
    return { body: out };
  }

  if (!hasReferenceMedia) {
    return { error: "reference mode requires images, audios, or videos" };
  }
  if (reference.images.length > spec.maxImages) {
    return { error: `${model} supports at most ${spec.maxImages} reference images` };
  }
  if (reference.audios.length > spec.maxAudios) {
    return { error: `${model} supports at most ${spec.maxAudios} reference audios` };
  }
  if (reference.videos.length > spec.maxVideos) {
    return {
      error: spec.maxVideos === 0
        ? `${model} does not support reference videos`
        : `${model} supports at most ${spec.maxVideos} reference video`,
    };
  }
  if (reference.images.length + reference.audios.length + reference.videos.length > spec.maxMedia) {
    return { error: `${model} supports at most ${spec.maxMedia} reference media items` };
  }
  if (reference.images.length > 0) out.images = reference.images;
  if (reference.audios.length > 0) out.audios = reference.audios;
  if (reference.videos.length > 0) out.videos = reference.videos;
  return { body: out };
}

/**
 * Map Agnes job payloads onto the shape 9Router clients poll.
 * Create payloads get `id`/`request_id` set to the encoded poll id; completed
 * polls mirror top-level `url` into `video.url` and `videos[]`.
 */
function transformResponse(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return json;
  const videoId = isNonEmptyString(json.video_id) ? json.video_id.trim() : null;
  const model = isNonEmptyString(json.model) ? json.model.trim() : null;
  const safeVideoId = videoId && ID_RE.test(videoId) ? videoId : null;
  const safeModel = model && MODEL_RE.test(model) ? model : null;

  // Create payloads carry video_id but no delivery url, poll timestamps, or
  // error; only those gain the encoded `id`/`request_id` the client polls with.
  const isCreate = Boolean(videoId)
    && json.url == null
    && json.started_at == null
    && json.completed_at == null
    && !json.error;
  if (isCreate) {
    const jobId = safeVideoId && safeModel ? encodeJobId(safeVideoId, safeModel) : (safeVideoId || videoId);
    return { ...json, id: jobId, request_id: jobId };
  }

  const out = { ...json };
  if (safeVideoId && safeModel && !out.request_id) {
    out.request_id = encodeJobId(safeVideoId, safeModel);
  }
  if (isNonEmptyString(json.url)) {
    out.video = { url: json.url };
    out.videos = [{ url: json.url }];
  }
  return out;
}

export default {
  buildRequest({ config, action, requestId, rawBody, contentType, token }) {
    const authHeaders = {
      Accept: "application/json",
      ...(config?.headers || {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    if (requestId) {
      const decoded = decodeJobId(requestId);
      if (!decoded) return { error: "Invalid Agnes video job id" };
      const params = new URLSearchParams({ video_id: decoded.videoId });
      if (decoded.model) params.set("model_name", decoded.model);
      return {
        method: "GET",
        url: `${queryEndpoint(config)}?${params.toString()}`,
        headers: authHeaders,
      };
    }

    if (action !== "generations") {
      // Agnes has one create endpoint; mode-specific media fields cover
      // keyframe/reference inputs, so there are no edit/extension routes.
      return { error: `Agnes video supports 'generations' only (got '${action}')` };
    }
    if (contentType && !contentType.includes("application/json")) {
      return { error: "Agnes video requires an application/json body" };
    }

    let parsed;
    try {
      const text = typeof rawBody === "string"
        ? rawBody
        : Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody ?? "");
      parsed = JSON.parse(text);
    } catch {
      return { error: "Invalid JSON body" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Invalid JSON body" };
    }

    const result = buildCreateBody(parsed);
    if (result.error) return { error: result.error };

    return {
      method: "POST",
      url: (config?.baseUrl || "https://apihub.agnes-ai.com/v1/videos").replace(/\/$/, ""),
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify(result.body),
    };
  },

  transformResponse,
};
