// Dashboard model test must surface the upstream retry-after reset instant
// (epoch ms) beside the verbatim error, so the UI can show a countdown.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/localDb", () => ({ getApiKeys: vi.fn(async () => [{ key: "test-key", isActive: true }]) }));
vi.mock("@/shared/constants/config", () => ({ UPDATER_CONFIG: { appPort: 20127 } }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "cli-token") }));

const { pingModelByKind, parseRetryAfterResetAt } = await import("../../src/app/api/models/test/ping.js");

describe("parseRetryAfterResetAt", () => {
  it("anchors numeric retry-after on the response Date header", () => {
    const headers = new Headers({
      date: "Sat, 12 Dec 2026 19:24:22 GMT",
      "retry-after": "16538",
    });
    expect(parseRetryAfterResetAt(headers)).toBe(Date.parse("2026-12-13T00:00:00Z"));
  });

  it("falls back to now when no Date header is present", () => {
    expect(parseRetryAfterResetAt({ "retry-after": "60" }, 1000)).toBe(61_000);
  });

  it("parses an HTTP-date retry-after", () => {
    const headers = new Headers({ "retry-after": "Sun, 13 Dec 2026 00:05:48 GMT" });
    expect(parseRetryAfterResetAt(headers)).toBe(Date.parse("2026-12-13T00:05:48Z"));
  });

  it("returns null when absent or invalid", () => {
    expect(parseRetryAfterResetAt(new Headers())).toBeNull();
    expect(parseRetryAfterResetAt(undefined)).toBeNull();
    expect(parseRetryAfterResetAt({ "retry-after": "soon" })).toBeNull();
  });
});

describe("pingModelByKind retry-after plumbing", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns retryAfterResetAt and keeps the upstream error verbatim", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({
        date: "Sat, 12 Dec 2026 19:24:22 GMT",
        "retry-after": "16538",
      }),
      text: async () => JSON.stringify({ error: { message: "Free usage limit reached." } }),
    });

    const result = await pingModelByKind("oc/big-pickle", "llm", "http://127.0.0.1:20127");

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Free usage limit reached.");
    expect(result.retryAfterResetAt).toBe(Date.parse("2026-12-13T00:00:00Z"));
  });

  it("omits retryAfterResetAt when the response has no retry-after header", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: { message: "Free usage limit reached." } }),
    });

    const result = await pingModelByKind("oc/big-pickle", "llm", "http://127.0.0.1:20127");

    expect(result.ok).toBe(false);
    expect(result.retryAfterResetAt).toBeUndefined();
  });
});
