// NVIDIA NIM GenAI image preview — sync JSON, artifacts[] with base64 JPEG out.
//
// Both published preview endpoints reject unknown fields (additionalProperties:false)
// and enforce per-model width/height/steps/cfg_scale limits at the schema layer,
// so the body is whitelisted and clamped to each model's verified envelope instead
// of forwarding OpenAI image fields (n, response_format, quality, ...).
import { nowSec } from "./_base.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";

const BASE_URL = PROVIDER_MEDIA["nvidia"]?.imageConfig?.baseUrl;

// Width/height steps of 16 and the 1,062,400-pixel area cap were verified live
// (422 responses); flux.2-klein-4b accepts 512..1344 despite its card listing 768+.
const MODEL_SPECS = {
  "black-forest-labs/flux-3-image-klein": {
    minDim: 512,
    maxDim: 1568,
    step: 16,
    maxArea: 1062400,
    minSteps: 1,
    maxSteps: 50,
    cfgScale: { minExclusive: 1, max: 20 },
    maxPromptLength: 2000,
  },
  "black-forest-labs/flux.2-klein-4b": {
    minDim: 512,
    maxDim: 1344,
    step: 16,
    maxArea: 1062400,
    minSteps: 1,
    maxSteps: 4,
    cfgScale: { min: 0, max: 1 },
    maxPromptLength: 10000,
  },
};
const DEFAULT_SPEC = MODEL_SPECS["black-forest-labs/flux-3-image-klein"];

function parseSize(size) {
  const match = /^(\d{2,5})x(\d{2,5})$/i.exec(String(size || "").trim());
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

function snapDim(value, spec) {
  const snapped = Math.round(Number(value) / spec.step) * spec.step;
  return Math.min(spec.maxDim, Math.max(spec.minDim, snapped));
}

// Scale both sides down together when the requested box exceeds the pixel cap,
// stepping the longer side down if flooring still leaves the area over budget.
function fitArea(width, height, spec) {
  if (width * height <= spec.maxArea) return { width, height };
  const scale = Math.sqrt(spec.maxArea / (width * height));
  let w = Math.max(spec.minDim, Math.floor((width * scale) / spec.step) * spec.step);
  let h = Math.max(spec.minDim, Math.floor((height * scale) / spec.step) * spec.step);
  while (w * h > spec.maxArea && (w > spec.minDim || h > spec.minDim)) {
    if (w >= h && w > spec.minDim) w -= spec.step;
    else if (h > spec.minDim) h -= spec.step;
    else break;
  }
  return { width: w, height: h };
}

export default {
  buildUrl: (model, creds) => {
    const override = typeof creds?.providerSpecificData?.baseUrl === "string"
      ? creds.providerSpecificData.baseUrl.trim().replace(/\/+$/, "")
      : "";
    const base = override || BASE_URL;
    if (!base) throw new Error("NVIDIA NIM: image endpoint base URL is not configured");
    if (typeof model !== "string" || !model || model.includes("..") || model.includes("//") || /[?#]/.test(model)) {
      throw new Error(`NVIDIA NIM: invalid model ID "${model}"`);
    }
    return `${base}/${model}`;
  },
  buildHeaders: (creds) => {
    const key = creds?.apiKey || creds?.accessToken;
    const headers = { "Content-Type": "application/json", "Accept": "application/json" };
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  },
  buildBody: (model, body) => {
    // The preview NIMs expose text-to-image only (flux.2-klein-4b 422s on `mode`).
    if (body?.image && !(Array.isArray(body.image) && body.image.length === 0)) {
      throw new Error("NVIDIA NIM preview image models do not accept a source image");
    }
    const spec = MODEL_SPECS[model] || DEFAULT_SPEC;
    const prompt = String(body?.prompt ?? "");
    if (prompt.length > spec.maxPromptLength) {
      throw new Error(`NVIDIA NIM: prompt exceeds ${spec.maxPromptLength} characters for ${model}`);
    }

    const req = { prompt };
    // "auto" / missing size: omit width/height and let the model default apply.
    const size = parseSize(body?.size);
    if (size) {
      const width = snapDim(size.width, spec);
      const height = snapDim(size.height, spec);
      Object.assign(req, fitArea(width, height, spec));
    }

    const rawSteps = body?.steps;
    if (rawSteps !== undefined && rawSteps !== null && rawSteps !== "") {
      const steps = Number(rawSteps);
      if (Number.isFinite(steps)) {
        req.steps = Math.min(spec.maxSteps, Math.max(spec.minSteps, Math.round(steps)));
      }
    }

    const rawCfg = body?.cfg_scale;
    if (rawCfg !== undefined && rawCfg !== null && rawCfg !== "") {
      const cfg = Number(rawCfg);
      if (Number.isFinite(cfg)) {
        if (spec.cfgScale.minExclusive !== undefined) {
          // flux-3 422s on cfg_scale <= 1; drop invalid low values so the documented default applies.
          if (cfg > spec.cfgScale.minExclusive) req.cfg_scale = Math.min(spec.cfgScale.max, cfg);
        } else {
          req.cfg_scale = Math.min(spec.cfgScale.max, Math.max(spec.cfgScale.min, cfg));
        }
      }
    }
    return req;
  },
  normalize: (responseBody) => {
    const artifacts = Array.isArray(responseBody?.artifacts) ? responseBody.artifacts : [];
    const data = artifacts
      .filter((artifact) => typeof artifact?.base64 === "string" && artifact.base64.length > 0)
      .map((artifact) => ({ b64_json: artifact.base64 }));
    return { created: nowSec(), data };
  },
};
