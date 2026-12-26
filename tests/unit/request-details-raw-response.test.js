// Persistence of the raw provider response string and the routed-model field.
// Regression: oversized payloads were replaced with a 200-char object stub, so
// the drawer could not show the raw SSE (and the routed `model` field was lost).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let adapter;

async function saveDetail(detail) {
  await db.saveRequestDetail(detail);
  await new Promise((r) => setTimeout(r, 150));
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-raw-detail-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  // 1 KB budget keeps the oversized case small and deterministic.
  await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1, observabilityMaxJsonSize: 1 });
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();
});

afterAll(() => {
  adapter?.close?.();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const ACTUAL_MODEL = "anthropic/claude-sonnet-4-20250514";

describe("providerResponse raw persistence", () => {
  it("keeps an under-budget raw stream as text and persists actualModel", async () => {
    const raw = `data: {"id":"gen-1","model":"${ACTUAL_MODEL}","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\ndata: [DONE]\n\n`;
    await saveDetail({
      id: "raw-under-cap", provider: "kilocode", model: "kilo-auto/free", actualModel: ACTUAL_MODEL,
      status: "success", tokens: {},
      providerResponse: raw,
      response: { content: "hi", thinking: null, type: "streaming" },
    });

    const got = await db.getRequestDetailById("raw-under-cap");
    expect(typeof got.providerResponse).toBe("string");
    expect(got.providerResponse).toBe(raw);
    expect(got.actualModel).toBe(ACTUAL_MODEL);
    expect(got.model).toBe("kilo-auto/free");
  });

  it("slices an oversized raw stream instead of replacing it with a tiny object stub", async () => {
    const frame = (i) => `data: {"id":"gen-1","model":"${ACTUAL_MODEL}","choices":[{"index":0,"delta":{"content":"chunk-${i}-${"x".repeat(40)}"},"finish_reason":null}]}\n\n`;
    const raw = Array.from({ length: 40 }, (_, i) => frame(i)).join("") + "data: [DONE]\n\n";
    expect(raw.length).toBeGreaterThan(4096);

    await saveDetail({
      id: "raw-over-cap", provider: "kilocode", model: "kilo-auto/free", actualModel: ACTUAL_MODEL,
      status: "success", tokens: {},
      providerResponse: raw,
      response: { content: "big", thinking: null, type: "streaming" },
    });

    const got = await db.getRequestDetailById("raw-over-cap");
    expect(typeof got.providerResponse).toBe("string");
    expect(got.providerResponse).toContain(`"model":"${ACTUAL_MODEL}"`);
    expect(got.providerResponse).toContain("chunk-0-");
    expect(got.providerResponse).toContain("[truncated: showing 1024 of ");
    expect(got.providerResponse).not.toContain("_truncated");
    expect(got.actualModel).toBe(ACTUAL_MODEL);
  });

  it("redacts private reasoning fields before persisting the raw stream", async () => {
    const raw = `data: {"model":"m","reasoning_opaque":"super-secret","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: [DONE]\n\n`;
    await saveDetail({
      id: "raw-redact", provider: "kilocode", model: "m", status: "success", tokens: {},
      providerResponse: raw,
      response: { content: "ok" },
    });

    const got = await db.getRequestDetailById("raw-redact");
    expect(got.providerResponse).toContain("[redacted]");
    expect(got.providerResponse).not.toContain("super-secret");
    expect(got.providerResponse).toContain("data: [DONE]");
  });
});
