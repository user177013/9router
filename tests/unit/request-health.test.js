// Request health aggregation: classification, success-rate math, and the
// requestDetails-backed query used by /api/usage/health.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  classifyFailure,
  classifyRequestRow,
  aggregateRequestHealth,
  normalizeErrorText,
} from "../../src/shared/utils/healthStats.js";

describe("classifyFailure", () => {
  it("buckets rate limits from status and text", () => {
    expect(classifyFailure({ statusCode: 429 })).toBe("rate_limit");
    expect(classifyFailure({ statusCode: 413, errorText: "rate_limit_exceeded" })).toBe("rate_limit");
    expect(classifyFailure({ errorText: "tokens per minute exceeded" })).toBe("rate_limit");
    expect(classifyFailure({ errorText: "Too Many Requests" })).toBe("rate_limit");
  });

  it("buckets quota/billing", () => {
    expect(classifyFailure({ statusCode: 402 })).toBe("quota");
    expect(classifyFailure({ statusCode: 403, errorText: "You exceeded your current quota" })).toBe("quota");
    expect(classifyFailure({ errorText: "insufficient credit" })).toBe("quota");
  });

  it("buckets auth before model/status fallbacks", () => {
    expect(classifyFailure({ statusCode: 401 })).toBe("auth");
    expect(classifyFailure({ statusCode: 403 })).toBe("auth");
    expect(classifyFailure({ errorText: "invalid api key provided" })).toBe("auth");
  });

  it("buckets missing models and bad requests", () => {
    expect(classifyFailure({ statusCode: 404 })).toBe("model_not_found");
    expect(classifyFailure({ statusCode: 400, errorText: "model is not supported" })).toBe("model_not_found");
    expect(classifyFailure({ statusCode: 400, errorText: "maximum context length exceeded" })).toBe("bad_request");
  });

  it("buckets overload, upstream 5xx, timeout, and network", () => {
    expect(classifyFailure({ statusCode: 503 })).toBe("overloaded");
    expect(classifyFailure({ statusCode: 529 })).toBe("overloaded");
    expect(classifyFailure({ statusCode: 500 })).toBe("upstream");
    expect(classifyFailure({ statusCode: 502, errorText: "bad gateway" })).toBe("upstream");
    expect(classifyFailure({ statusCode: 504 })).toBe("timeout");
    expect(classifyFailure({ errorText: "stream stall timeout" })).toBe("timeout");
    expect(classifyFailure({ errorText: "connect ECONNREFUSED 127.0.0.1:42901" })).toBe("network");
    expect(classifyFailure({ errorText: "socket hang up" })).toBe("network");
  });

  it("treats client aborts as aborted, not provider failures", () => {
    expect(classifyFailure({ rowStatus: "aborted", errorText: "client_disconnected" })).toBe("client_abort");
    expect(classifyFailure({ statusCode: 499 })).toBe("client_abort");
    expect(classifyFailure({ rowStatus: "aborted", errorText: "stream stall timeout" })).toBe("timeout");
  });

  it("falls back to stream_error when status-free text exists, else unknown", () => {
    expect(classifyFailure({ errorText: "connection dropped" })).toBe("stream_error");
    expect(classifyFailure({})).toBe("unknown");
  });

  it("normalizes object/error payloads", () => {
    expect(normalizeErrorText({ message: "boom" })).toBe("boom");
    expect(normalizeErrorText({ error: { message: "nested" } })).toContain("nested");
    expect(normalizeErrorText(null)).toBe("");
  });
});

describe("classifyRequestRow", () => {
  it("classifies success, error, aborted, streaming, and unknown rows", () => {
    expect(classifyRequestRow({ status: "success" }).outcome).toBe("success");
    expect(classifyRequestRow({ status: "error", statusCode: 502 }).outcome).toBe("failure");
    expect(classifyRequestRow({ status: "error", statusCode: 502 }).errorClass).toBe("upstream");
    expect(classifyRequestRow({ status: "aborted", errorText: "client_disconnected" }).outcome).toBe("aborted");
    expect(classifyRequestRow({ status: "streaming" }).outcome).toBe("pending");
    expect(classifyRequestRow({ status: null }).outcome).toBe("ignored");
  });
});

describe("aggregateRequestHealth", () => {
  const rows = [
    { timestamp: "2026-12-24T00:00:00.000Z", provider: "openai", model: "gpt-5", status: "success", latencyMs: 800 },
    { timestamp: "2026-12-24T00:01:00.000Z", provider: "openai", model: "gpt-5", status: "success", latencyMs: 1200 },
    { timestamp: "2026-12-24T00:02:00.000Z", provider: "openai", model: "gpt-5", status: "success", latencyMs: 1000 },
    { timestamp: "2026-12-24T00:03:00.000Z", provider: "openai", model: "gpt-5", status: "error", statusCode: 429, errorText: "rate limit", latencyMs: null },
    { timestamp: "2026-12-24T00:04:00.000Z", provider: "claude", model: "claude-x", status: "success", latencyMs: 500 },
    { timestamp: "2026-12-24T00:05:00.000Z", provider: "claude", model: "claude-x", status: "error", statusCode: 401, errorText: "invalid api key", latencyMs: null },
    { timestamp: "2026-12-24T00:06:00.000Z", provider: "claude", model: "claude-x", status: "aborted", errorText: "client_disconnected", latencyMs: null },
    { timestamp: "2026-12-24T00:07:00.000Z", provider: "claude", model: "claude-x", status: "streaming", latencyMs: null },
  ];

  it("computes per-provider and per-model success rates excluding aborts/pending", () => {
    const health = aggregateRequestHealth(rows, { period: "24h" });
    expect(health.summary).toMatchObject({
      attempts: 6,
      successes: 4,
      failures: 2,
      aborted: 1,
      pending: 1,
    });
    expect(health.summary.successRate).toBeCloseTo(4 / 6);

    const openai = health.providers.find((p) => p.provider === "openai");
    expect(openai.attempts).toBe(4);
    expect(openai.successRate).toBeCloseTo(0.75);
    expect(openai.topError).toBe("rate_limit");
    expect(openai.p95LatencyMs).toBe(1200);

    const claude = health.providers.find((p) => p.provider === "claude");
    expect(claude.attempts).toBe(2);
    expect(claude.successRate).toBeCloseTo(0.5);
    expect(claude.topError).toBe("auth");
    expect(claude.aborted).toBe(1);
    expect(claude.pending).toBe(1);
  });

  it("tracks last success and last failure separately, ignoring aborts and pending rows", () => {
    const health = aggregateRequestHealth(rows);
    const openai = health.providers.find((p) => p.provider === "openai");
    expect(openai.lastSuccess).toBe("2026-12-24T00:02:00.000Z");
    expect(openai.lastFailure).toBe("2026-12-24T00:03:00.000Z");

    // Aborted/pending rows at 00:06/00:07 must not advance either timestamp.
    const claude = health.providers.find((p) => p.provider === "claude");
    expect(claude.lastSuccess).toBe("2026-12-24T00:04:00.000Z");
    expect(claude.lastFailure).toBe("2026-12-24T00:05:00.000Z");

    const openaiModel = health.models.find((m) => m.provider === "openai" && m.model === "gpt-5");
    expect(openaiModel.lastSuccess).toBe("2026-12-24T00:02:00.000Z");
    expect(openaiModel.lastFailure).toBe("2026-12-24T00:03:00.000Z");

    const rateLimit = health.errorClasses.find((c) => c.key === "rate_limit");
    expect(rateLimit.lastFailure).toBe("2026-12-24T00:03:00.000Z");
  });

  it("leaves lastSuccess/lastFailure null when only aborts or pending rows exist", () => {
    const health = aggregateRequestHealth([
      { timestamp: "2026-12-24T00:00:00.000Z", provider: "x", model: "m", status: "aborted", errorText: "client_disconnected" },
      { timestamp: "2026-12-24T00:01:00.000Z", provider: "x", model: "m", status: "streaming" },
    ]);
    expect(health.providers[0].lastSuccess).toBeNull();
    expect(health.providers[0].lastFailure).toBeNull();
  });

  it("sorts providers by lowest success rate, keeping low-sample providers last", () => {
    const rowsFor = (provider, successes, failures) => [
      ...Array.from({ length: successes }, () => ({
        timestamp: "2026-12-24T00:00:00.000Z",
        provider,
        model: "m",
        status: "success",
      })),
      ...Array.from({ length: failures }, () => ({
        timestamp: "2026-12-24T00:00:00.000Z",
        provider,
        model: "m",
        status: "error",
        statusCode: 429,
        errorText: "rate limit",
      })),
    ];
    const health = aggregateRequestHealth([
      ...rowsFor("noisy", 2, 98), // 2% success, 100 attempts
      ...rowsFor("dead", 0, 10), // 0% success, 10 attempts
      ...rowsFor("healthy", 95, 5), // 95% success, 100 attempts
      ...rowsFor("tiny-dead", 0, 1), // 0% but below the low-sample threshold
      ...rowsFor("tiny-ok", 1, 0), // 100% but below the low-sample threshold
      {
        timestamp: "2026-12-24T00:00:00.000Z",
        provider: "aborted-only",
        model: "m",
        status: "aborted",
        errorText: "client_disconnected",
      },
    ]);
    expect(health.providers.map((p) => p.provider)).toEqual([
      "dead",
      "noisy",
      "healthy",
      "tiny-dead",
      "tiny-ok",
      "aborted-only",
    ]);
  });

  it("sorts models by failures, breaking ties on volume", () => {
    const health = aggregateRequestHealth(rows);
    expect(health.models[0]).toMatchObject({ provider: "openai", model: "gpt-5", failures: 1, attempts: 4 });
    expect(health.summary.failingModelCount).toBe(2);
  });

  it("surfaces failure classes with sample text and share", () => {
    const health = aggregateRequestHealth(rows);
    const keys = health.errorClasses.map((c) => c.key).sort();
    expect(keys).toEqual(["auth", "rate_limit"]);
    const rateLimit = health.errorClasses.find((c) => c.key === "rate_limit");
    expect(rateLimit).toMatchObject({ label: "Rate limit", tone: "warning", count: 1 });
    expect(rateLimit.share).toBeCloseTo(0.5);
    expect(rateLimit.sample.message).toBe("rate limit");
  });

  it("marks 1-attempt models as small sample only in UI, but computes rate", () => {
    const health = aggregateRequestHealth([
      { timestamp: "2026-12-24T00:00:00.000Z", provider: "x", model: "m", status: "success" },
    ]);
    expect(health.providers[0].successRate).toBe(1);
    expect(health.summary.attempts).toBe(1);
  });

  it("returns null successRate when nothing completed", () => {
    const health = aggregateRequestHealth([
      { timestamp: "2026-12-24T00:00:00.000Z", provider: "x", model: "m", status: "aborted", errorText: "client_disconnected" },
    ]);
    expect(health.providers[0].successRate).toBeNull();
    expect(health.summary.attempts).toBe(0);
  });
});

// DB-backed path: requestDetails rows → getRequestHealth().
const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-health-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1 });
});

afterAll(async () => {
  const { getAdapter } = await import("@/lib/db/driver.js");
  const adapter = await getAdapter();
  adapter?.close?.();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function save(detail) {
  await db.saveRequestDetail(detail);
  await new Promise((r) => setTimeout(r, 120));
}

describe("getRequestHealth (DB)", () => {
  it("aggregates stored rows, excludes warp, and reports the retained window", async () => {
    const now = Date.now();
    await save({
      id: "h-1", timestamp: new Date(now - 5000).toISOString(),
      provider: "openai", model: "gpt-5", status: "success",
      latency: { ttft: 100, total: 900 }, tokens: {}, request: {}, response: {},
    });
    await save({
      id: "h-2", timestamp: new Date(now - 4000).toISOString(),
      provider: "openai", model: "gpt-5", status: "error",
      latency: { ttft: 0, total: 200 }, tokens: {}, request: {},
      response: { status: 429, error: "rate limit exceeded" },
    });
    await save({
      id: "h-3", timestamp: new Date(now - 3000).toISOString(),
      provider: "warp", model: "READINESS", status: "error",
      latency: { ttft: 0, total: 0 }, tokens: {}, request: {},
      response: { error: "ECONNREFUSED" },
    });

    const health = await db.getRequestHealth({ period: "24h" });
    expect(health.providers.map((p) => p.provider)).toEqual(["openai"]);
    expect(health.providers[0]).toMatchObject({ attempts: 2, successes: 1, failures: 1, topError: "rate_limit" });
    expect(health.window).toMatchObject({ count: 2, capped: false, maxRecords: 10000 });
    expect(health.window.from).toBeTruthy();
    expect(health.window.to).toBeTruthy();
    expect(health.recording).toMatchObject({ enabled: true, maxRecords: 10000 });
  });

  it("filters by provider and model", async () => {
    await save({
      id: "h-4", timestamp: new Date().toISOString(),
      provider: "claude", model: "claude-x", status: "success",
      latency: { ttft: 50, total: 500 }, tokens: {}, request: {}, response: { content: "ok" },
    });
    const filtered = await db.getRequestHealth({ period: "24h", provider: "claude", model: "claude-x" });
    expect(filtered.providers).toHaveLength(1);
    expect(filtered.providers[0]).toMatchObject({ provider: "claude", successes: 1, failures: 0 });
    expect(filtered.summary.successRate).toBe(1);
  });

  it("tolerates corrupt JSON rows without crashing", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    adapter.run(
      `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?)`,
      ["h-corrupt", new Date().toISOString(), "openai", "gpt-5", null, "error", "{not-json"]
    );
    const health = await db.getRequestHealth({ period: "24h" });
    expect(health.providers.find((p) => p.provider === "openai").failures).toBeGreaterThanOrEqual(1);
  });
});
