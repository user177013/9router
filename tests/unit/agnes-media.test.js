/**
 * Unit tests for Agnes AI image + video media providers.
 *
 * Covers:
 *  - registry / media-tab wiring (image + video serviceKinds, configs, model kinds)
 *  - image adapter: endpoint, auth, extra_body quirks, size/ratio normalization,
 *    base64 mapping, response normalization
 *  - video adapter: POST /v1/videos body normalization, job-id round trip,
 *    GET /agnesapi?video_id=&model_name= polling, response mapping, validation
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";
import { handleVideoProxyCore, getVideoConfig } from "open-sse/handlers/videoCore.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { getVideoAdapter } from "open-sse/handlers/videoProviders/index.js";
import { PROVIDER_MEDIA, PROVIDER_MODELS } from "open-sse/providers/index.js";
import { getProvidersByKind } from "@/shared/constants/providers.js";
import { TYPED_KINDS } from "@/shared/utils/selectableModels.js";
import { getModelInfoCore } from "open-sse/services/model.js";

const originalFetch = global.fetch;
const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const IMAGE_MODEL = "agnes-image-2.5-flash";

function parseBody(call) {
  return JSON.parse(call[1].body);
}

describe("agnes media wiring", () => {
  it("exposes image + video configs and service kinds to the media tabs", () => {
    expect(getImageAdapter("agnes")).toBeTruthy();
    expect(getVideoAdapter("agnes")).toBeTruthy();
    expect(getVideoConfig("agnes")).toEqual({
      baseUrl: "https://apihub.agnes-ai.com/v1/videos",
      queryUrl: "https://apihub.agnes-ai.com/agnesapi",
    });
    expect(PROVIDER_MEDIA.agnes.imageConfig.baseUrl).toBe("https://apihub.agnes-ai.com/v1/images/generations");
    expect(PROVIDER_MEDIA.agnes.serviceKinds).toEqual(expect.arrayContaining(["image", "video"]));
    expect(getProvidersByKind("image").some((p) => p.id === "agnes")).toBe(true);
    expect(getProvidersByKind("video").some((p) => p.id === "agnes")).toBe(true);
  });

  it("seeds image and video models under the agnes alias", () => {
    const images = PROVIDER_MODELS.agnes.filter((m) => m.kind === "image").map((m) => m.id);
    const videos = PROVIDER_MODELS.agnes.filter((m) => m.kind === "video").map((m) => m.id);
    expect(images).toEqual(["agnes-image-2.5-flash", "agnes-image-2.1-flash", "agnes-image-2.0-flash"]);
    expect(videos).toEqual(["agnes-video-2.5", "agnes-video-2.5-flash", "agnes-video-3.0-preview"]);
  });

  it("treats video as a typed picker kind and infers agnes from bare model ids", async () => {
    expect(TYPED_KINDS.has("video")).toBe(true);
    expect(await getModelInfoCore("agnes-video-2.5", {})).toEqual({ provider: "agnes", model: "agnes-video-2.5" });
    expect(await getModelInfoCore(IMAGE_MODEL, {})).toEqual({ provider: "agnes", model: IMAGE_MODEL });
  });
});

describe("agnes image adapter", () => {
  beforeEach(() => { global.fetch = vi.fn(); });
  afterEach(() => { global.fetch = originalFetch; });

  it("sends documented fields only and moves response_format under extra_body", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      created: 1780000000,
      data: [{ url: "https://storage.googleapis.com/agnes-aigc/xxx.png", b64_json: null, revised_prompt: null }],
    }));

    const result = await handleImageGenerationCore({
      body: {
        model: `agnes/${IMAGE_MODEL}`,
        prompt: "A luminous floating city",
        n: 1,
        size: "auto",
        ratio: "16:9",
        quality: "auto",
        background: "auto",
        response_format: "url",
        output_format: "png",
        watermark: true,
        prompt_extend: true,
      },
      modelInfo: { provider: "agnes", model: IMAGE_MODEL },
      credentials: { apiKey: "agnes-key" },
    });

    expect(result.success).toBe(true);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://apihub.agnes-ai.com/v1/images/generations");
    expect(init.headers.Authorization).toBe("Bearer agnes-key");
    expect(init.headers["Content-Type"]).toBe("application/json");

    const sent = JSON.parse(init.body);
    expect(sent).toEqual({
      model: IMAGE_MODEL,
      prompt: "A luminous floating city",
      size: "1K",
      ratio: "16:9",
      extra_body: { response_format: "url" },
    });
    expect(sent.response_format).toBeUndefined();
    expect(sent.n).toBeUndefined();
    expect(sent.quality).toBeUndefined();
    expect(sent.watermark).toBeUndefined();

    const body = await result.response.json();
    expect(body.data[0].url).toBe("https://storage.googleapis.com/agnes-aigc/xxx.png");
  });

  it("moves reference images into extra_body.image for image-to-image", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      created: 1780000000,
      data: [{ url: "https://cdn/out.png" }],
    }));

    const result = await handleImageGenerationCore({
      body: {
        model: `agnes/${IMAGE_MODEL}`,
        prompt: "Make it orange",
        image: "https://example.com/input.png",
        response_format: "b64_json",
      },
      modelInfo: { provider: "agnes", model: IMAGE_MODEL },
      credentials: { apiKey: "agnes-key" },
    });

    expect(result.success).toBe(true);
    const sent = parseBody(global.fetch.mock.calls[0]);
    expect(sent.size).toBe("1K");
    expect(sent.extra_body).toEqual({
      image: ["https://example.com/input.png"],
      response_format: "b64_json",
    });
    expect(sent.return_base64).toBeUndefined();
  });

  it("uses top-level return_base64 for text-to-image Base64 output", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      created: 1780000000,
      data: [{ b64_json: "aGVsbG8=" }],
    }));

    await handleImageGenerationCore({
      body: { model: `agnes/${IMAGE_MODEL}`, prompt: "glass cube", response_format: "b64_json" },
      modelInfo: { provider: "agnes", model: IMAGE_MODEL },
      credentials: { apiKey: "agnes-key" },
    });

    const sent = parseBody(global.fetch.mock.calls[0]);
    expect(sent.return_base64).toBe(true);
    expect(sent.extra_body).toBeUndefined();
    expect(sent.response_format).toBeUndefined();
  });

  it("maps auto size to an exact size for the legacy 2.0 model", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      created: 1780000000,
      data: [{ url: "https://cdn/out.png" }],
    }));

    await handleImageGenerationCore({
      body: { model: "agnes/agnes-image-2.0-flash", prompt: "cube", size: "auto", ratio: "16:9" },
      modelInfo: { provider: "agnes", model: "agnes-image-2.0-flash" },
      credentials: { apiKey: "agnes-key" },
    });

    const sent = parseBody(global.fetch.mock.calls[0]);
    expect(sent.size).toBe("1024x1024");
    expect(sent.ratio).toBeUndefined();
  });
});

describe("agnes video adapter", () => {
  beforeEach(() => { global.fetch = vi.fn(); });
  afterEach(() => { global.fetch = originalFetch; });

  it("POSTs normalized JSON to /v1/videos and returns a poll-able job id", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      id: "task_abc",
      task_id: "task_abc",
      video_id: "video_abc",
      object: "video",
      model: "agnes-video-2.5",
      status: "queued",
      progress: 0,
      created_at: 1786900000,
      seconds: "5",
      size: "720P",
    }));

    const result = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({
        model: "agnes/agnes-video-2.5",
        prompt: "cats with brass instruments",
        n: 1,
        width: 1280,
        height: 720,
        fps: 24,
        quality: "standard",
        size: "auto",
      }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });

    expect(result.success).toBe(true);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://apihub.agnes-ai.com/v1/videos");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer agnes-key");
    expect(JSON.parse(init.body)).toEqual({
      model: "agnes-video-2.5",
      prompt: "cats with brass instruments",
      mode: "text",
      size: "720P",
      aspect_ratio: "16:9",
      seconds: "5",
    });

    const body = await result.response.json();
    expect(body.id).toBe(body.request_id);
    expect(body.video_id).toBe("video_abc");
  });

  it("infers keyframe mode from an image input and keeps only frame fields", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      id: "task_1", video_id: "video_1", model: "agnes-video-2.5", status: "queued",
    }));

    await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({
        model: "agnes-video-2.5",
        prompt: "person walks to window",
        image: "https://example.com/first.png",
        images: ["https://example.com/ignored.png"],
        seconds: 20,
      }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });

    const sent = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sent.mode).toBe("keyframe");
    expect(sent.first_frame).toBe("https://example.com/first.png");
    expect(sent.images).toBeUndefined();
    expect(sent.seconds).toBe("12");
  });

  it("infers reference mode and validates flash-specific limits", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      id: "task_2", video_id: "video_2", model: "agnes-video-2.5-flash", status: "queued",
    }));

    const ok = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({
        model: "agnes-video-2.5-flash",
        prompt: "Use <Picture 1> as the subject",
        images: ["https://example.com/a.png"],
        audios: ["https://example.com/a.mp3"],
        aspect_ratio: "auto",
      }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });
    expect(ok.success).toBe(true);
    const sent = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sent).toMatchObject({
      mode: "reference",
      size: "720P",
      aspect_ratio: "16:9",
      images: ["https://example.com/a.png"],
      audios: ["https://example.com/a.mp3"],
    });

    global.fetch.mockClear();
    const withVideo = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({
        model: "agnes-video-2.5-flash",
        prompt: "follow <Video 1>",
        videos: [{ url: "https://example.com/in.mp4" }],
      }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });
    expect(withVideo.success).toBe(false);
    expect(withVideo.status).toBe(400);
    expect(withVideo.error).toContain("does not support reference videos");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects non-text modes on the text-only 3.0 preview and missing reference media", async () => {
    const preview = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({
        model: "agnes-video-3.0-preview",
        prompt: "car on coast",
        mode: "keyframe",
        first_frame: "https://example.com/first.png",
      }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });
    expect(preview.success).toBe(false);
    expect(preview.status).toBe(400);
    expect(preview.error).toContain("supports text mode only");

    const emptyRef = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({ model: "agnes-video-2.5", prompt: "x", mode: "reference" }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });
    expect(emptyRef.success).toBe(false);
    expect(emptyRef.error).toContain("reference mode requires");
    expect(global.fetch).not.toHaveBeenCalled();

    global.fetch.mockResolvedValueOnce(jsonResponse({
      id: "task_3", video_id: "video_3", model: "agnes-video-3.0-preview", status: "queued",
    }));
    const defaultSize = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({ model: "agnes-video-3.0-preview", prompt: "car on coast" }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });
    expect(defaultSize.success).toBe(true);
    const sent = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(sent).toMatchObject({ mode: "text", size: "1080P" });
    expect(sent.seconds).toBeUndefined();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("polls GET /agnesapi?video_id=&model_name= using the encoded job id", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({
      id: "task_abc", video_id: "video_abc", model: "agnes-video-2.5", status: "queued",
    }));
    const create = await handleVideoProxyCore({
      provider: "agnes",
      action: "generations",
      rawBody: JSON.stringify({ model: "agnes-video-2.5", prompt: "x", mode: "keyframe", first_frame: "https://e/f.png" }),
      contentType: "application/json",
      credentials: { apiKey: "agnes-key" },
    });
    const { request_id: jobId } = await create.response.json();

    global.fetch.mockClear();
    const completed = {
      completed_at: 1790062857,
      created_at: 1790062812,
      error: null,
      expires_at: null,
      id: "task_abc",
      internal_progress: 0,
      internal_status: "pending",
      object: "video",
      progress: 100,
      quality: "standard",
      remixed_from_video_id: null,
      seconds: "4",
      size: "720P",
      started_at: 1790062812,
      status: "completed",
      url: "https://example.com/generated/video.mp4",
    };
    global.fetch.mockResolvedValueOnce(jsonResponse(completed));

    const poll = await handleVideoProxyCore({
      provider: "agnes",
      requestId: jobId,
      credentials: { apiKey: "agnes-key" },
    });

    expect(poll.success).toBe(true);
    const [url, init] = global.fetch.mock.calls[0];
    expect(init.method).toBe("GET");
    expect(url).toBe("https://apihub.agnes-ai.com/agnesapi?video_id=video_abc&model_name=agnes-video-2.5");
    expect(init.headers.Authorization).toBe("Bearer agnes-key");
    expect(init.body).toBeUndefined();

    const body = await poll.response.json();
    expect(body.status).toBe("completed");
    expect(body.url).toBe("https://example.com/generated/video.mp4");
    expect(body.video).toEqual({ url: "https://example.com/generated/video.mp4" });
    expect(body.videos).toEqual([{ url: "https://example.com/generated/video.mp4" }]);
  });

  it("polls a raw video_id without model_name and rejects edits/extensions", async () => {
    global.fetch.mockResolvedValueOnce(jsonResponse({ status: "completed", url: "https://cdn/v.mp4" }));

    const poll = await handleVideoProxyCore({
      provider: "agnes",
      requestId: "video_raw123",
      credentials: { apiKey: "agnes-key" },
    });
    expect(poll.success).toBe(true);
    expect(global.fetch.mock.calls[0][0]).toBe("https://apihub.agnes-ai.com/agnesapi?video_id=video_raw123");

    global.fetch.mockClear();
    for (const action of ["edits", "extensions"]) {
      const result = await handleVideoProxyCore({
        provider: "agnes",
        action,
        rawBody: JSON.stringify({ model: "agnes-video-2.5", prompt: "x" }),
        contentType: "application/json",
        credentials: { apiKey: "agnes-key" },
      });
      expect(result.success).toBe(false);
      expect(result.status).toBe(400);
      expect(result.error).toContain("supports 'generations' only");
    }
    expect(global.fetch).not.toHaveBeenCalled();

    const badId = await handleVideoProxyCore({
      provider: "agnes",
      requestId: "../etc/passwd",
      credentials: { apiKey: "agnes-key" },
    });
    expect(badId.success).toBe(false);
    expect(badId.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
