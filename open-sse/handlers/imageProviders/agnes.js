// Agnes AI image generation — https://wiki.agnes-ai.com/en/docs/agnes-image-2-5-flash
//
// OpenAI-shaped response, but the request has quirks createOpenAIAdapter cannot
// express:
//   • `response_format` is rejected at the top level (400) and must live under
//     `extra_body.response_format`; text-to-image Base64 uses `return_base64`.
//   • Reference images for image-to-image / multi-image must be sent inside
//     `extra_body.image` as an array of URLs or data URIs.
//   • 2.1/2.5 take `1K`–`4K` size tiers with an optional `ratio`; 2.0 takes
//     exact pixel sizes only, so the adapter maps between the two shapes.
import { nowSec } from "./_base.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";

const BASE_URL = PROVIDER_MEDIA.agnes?.imageConfig?.baseUrl || "https://apihub.agnes-ai.com/v1/images/generations";

const TIER_DIMENSIONS = { "1K": "1024x1024", "2K": "2048x2048", "3K": "3072x3072", "4K": "4096x4096" };
const MODERN_TIERS = new Set(["1K", "2K", "3K", "4K"]);
const SUPPORTED_RATIOS = new Set(["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"]);
const OUTPUT_FORMATS = new Set(["url", "b64_json"]);
const LEGACY_PREFIX = "agnes-image-2.0";

/** 2.0 predates tier sizes and `ratio`; newer/passthrough ids use the modern shape. */
function isLegacySizeModel(model) {
  return String(model).startsWith(LEGACY_PREFIX);
}

/**
 * Resolve the requested size to a value Agnes accepts.
 * Precondition: `rawSize` is the client's `size` (tier, pixel size, or `auto`).
 * Postcondition: legacy models get exact dimensions, modern models get a tier
 * (or the caller's legacy pixel size, which 2.1/2.5 normalize upstream).
 */
function normalizeSize(model, rawSize) {
  const size = typeof rawSize === "string" ? rawSize.trim() : "";
  const upper = size.toUpperCase();
  if (isLegacySizeModel(model)) {
    if (!size || upper === "AUTO") return "1024x1024";
    if (TIER_DIMENSIONS[upper]) return TIER_DIMENSIONS[upper];
    return size;
  }
  if (!size || upper === "AUTO") return "1K";
  return MODERN_TIERS.has(upper) ? upper : size;
}

function addImageRefs(target, value) {
  const items = Array.isArray(value) ? value : value == null ? [] : [value];
  for (const item of items) {
    const ref = typeof item === "string"
      ? item.trim()
      : (item && typeof item === "object" && typeof item.url === "string" ? item.url.trim() : "");
    if (ref && !target.includes(ref)) target.push(ref);
  }
}

/**
 * Build the Agnes request body.
 * Postcondition: only documented Agnes fields are emitted (`model`, `prompt`,
 * `size`, optional `ratio`/`return_base64`/`extra_body`); unsupported defaults
 * sent by generic clients (n, quality, background, output_format, watermark…)
 * are dropped, and `image`/`images` plus `response_format` are moved under
 * `extra_body` so the upstream never sees a top-level `response_format`.
 */
function buildBody(model, body) {
  const images = [];
  for (const key of ["image", "images", "image_url", "image_urls"]) addImageRefs(images, body[key]);
  const extraBody = body.extra_body && typeof body.extra_body === "object" && !Array.isArray(body.extra_body)
    ? { ...body.extra_body }
    : {};
  addImageRefs(images, extraBody.image);
  if (images.length > 0) extraBody.image = images;
  else delete extraBody.image;

  const out = {
    model,
    prompt: body.prompt,
    size: normalizeSize(model, body.size),
  };

  const ratio = typeof body.ratio === "string" ? body.ratio.trim() : "";
  if (!isLegacySizeModel(model) && SUPPORTED_RATIOS.has(ratio)) out.ratio = ratio;

  const explicitExtraFormat = typeof extraBody.response_format === "string"
    ? extraBody.response_format.trim().toLowerCase()
    : "";
  const requestedFormat = typeof body.response_format === "string" && body.response_format.trim()
    ? body.response_format.trim().toLowerCase()
    : explicitExtraFormat;
  const validFormat = OUTPUT_FORMATS.has(requestedFormat) ? requestedFormat : "";
  // Text-to-image Base64 uses top-level return_base64; image-to-image Base64
  // uses extra_body.response_format. Never emit both.
  const wantsBase64 = validFormat ? validFormat === "b64_json" : body.return_base64 === true;
  if (wantsBase64) {
    if (images.length > 0) extraBody.response_format = "b64_json";
    else {
      out.return_base64 = true;
      delete extraBody.response_format;
    }
  } else if (validFormat === "url") {
    extraBody.response_format = "url";
  }

  if (Object.keys(extraBody).length > 0) out.extra_body = extraBody;
  return out;
}

function normalize(responseBody) {
  if (!responseBody || typeof responseBody !== "object" || !Array.isArray(responseBody.data)) {
    return responseBody;
  }
  return {
    ...responseBody,
    created: Number.isFinite(responseBody.created) ? responseBody.created : nowSec(),
    data: responseBody.data,
  };
}

export default {
  buildUrl: () => BASE_URL,
  buildHeaders: (creds) => {
    const key = creds?.apiKey || creds?.accessToken;
    return {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    };
  },
  buildBody,
  normalize,
};
