import { describe, expect, it } from "vitest";

import agnes from "../../open-sse/providers/registry/agnes.js";

// Seeds for Agnes AI. The live catalogue (apihub.agnes-ai.com/v1/models)
// answers 401 without a token, so these ids are a curated starting set and
// passthroughModels still accepts anything the account actually has.

describe("agnes registry model seeds", () => {
  it("declares the chat, System One and media seeds", () => {
    expect(agnes.models.map((m) => m.id)).toEqual([
      "agnes-2.5-flash",
      "agnes-2.5-pro",
      "agnes-2.5-pro-beta",
      "agnes-3.0-flash",
      "agnes-sys1-1.0",
      "agnes-image-2.5-flash",
      "agnes-image-2.1-flash",
      "agnes-image-2.0-flash",
      "agnes-video-2.5",
      "agnes-video-2.5-flash",
      "agnes-video-3.0-preview",
    ]);
  });

  it("routes agnes-sys1-1.0 through the System One lane", () => {
    expect(agnes.models.find((m) => m.id === "agnes-sys1-1.0")?.kind).toBe("systemone");
    expect(agnes.serviceKinds).toEqual(["llm", "systemone", "image", "video"]);
    expect(agnes.systemoneConfig).toEqual({
      baseUrl: "https://apihub.agnes-ai.com/v1/systemone",
      authType: "apikey",
      authHeader: "bearer",
    });
  });

  it("seeds image and video models with their media kind and configs", () => {
    const imageModels = agnes.models.filter((m) => m.kind === "image").map((m) => m.id);
    const videoModels = agnes.models.filter((m) => m.kind === "video").map((m) => m.id);
    expect(imageModels).toEqual(["agnes-image-2.5-flash", "agnes-image-2.1-flash", "agnes-image-2.0-flash"]);
    expect(videoModels).toEqual(["agnes-video-2.5", "agnes-video-2.5-flash", "agnes-video-3.0-preview"]);
    expect(agnes.imageConfig).toEqual({ baseUrl: "https://apihub.agnes-ai.com/v1/images/generations" });
    expect(agnes.videoConfig).toEqual({
      baseUrl: "https://apihub.agnes-ai.com/v1/videos",
      queryUrl: "https://apihub.agnes-ai.com/agnesapi",
    });
  });

  it("gives every model a display name", () => {
    for (const m of agnes.models) {
      expect(typeof m.name, m.id).toBe("string");
      expect(m.name.length, m.id).toBeGreaterThan(0);
    }
  });

  it("keeps passthroughModels so newer ids still work", () => {
    expect(agnes.passthroughModels).toBe(true);
  });

  it("does not claim a modelsFetcher for an endpoint that needs a token", () => {
    // /v1/models returns 401 "Token not provided" without auth, so a public
    // modelsFetcher would just surface an error instead of a list.
    expect(agnes.modelsFetcher).toBeUndefined();
  });

  it("leaves transport untouched", () => {
    expect(agnes.transport.baseUrl).toBe("https://apihub.agnes-ai.com/v1/chat/completions");
    expect(agnes.transport.validateUrl).toBe("https://apihub.agnes-ai.com/v1/models");
  });
});
