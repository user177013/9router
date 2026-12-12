import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWarpDiagnosticRecord, isWarpTransportError } from "../../src/lib/warp/diagnostics.js";

const originalDataDir = process.env.DATA_DIR;
const originalBatchSize = process.env.OBSERVABILITY_BATCH_SIZE;
let tempDir;
let db;
let warp;
let dbDriver;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-warp-logs-"));
  process.env.DATA_DIR = tempDir;
  process.env.OBSERVABILITY_BATCH_SIZE = "1";
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  dbDriver = await import("@/lib/db/driver.js");
  await db.initDb();
  await db.updateSettings({ observabilityBatchSize: 1, enableObservability: false });
  warp = await import("../../src/lib/warp/index.js");
});

afterAll(async () => {
  const adapter = await dbDriver.getAdapter();
  adapter?.close?.();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  if (originalBatchSize === undefined) delete process.env.OBSERVABILITY_BATCH_SIZE;
  else process.env.OBSERVABILITY_BATCH_SIZE = originalBatchSize;
});

describe("createWarpDiagnosticRecord", () => {
  it("uses a dashboard-filterable WARP provider category for errors", () => {
    const record = createWarpDiagnosticRecord("READINESS", "ECONNREFUSED", { port: 42901 });

    expect(record).toMatchObject({
      provider: "warp",
      model: "READINESS",
      status: "error",
      request: { category: "warp", event: "READINESS", port: 42901 },
      response: { error: "ECONNREFUSED" },
    });
  });

  it("recognizes connection failures without classifying upstream HTTP errors as WARP failures", () => {
    expect(isWarpTransportError({ code: "ECONNREFUSED" })).toBe(true);
    expect(isWarpTransportError("connect ETIMEDOUT 127.0.0.1:42901")).toBe(true);
    expect(isWarpTransportError({ code: "UND_ERR_SOCKET" })).toBe(true);
    expect(isWarpTransportError("upstream returned 429")).toBe(false);
  });

  it("redacts sensitive values from captured wireproxy stderr", () => {
    const record = createWarpDiagnosticRecord("WIREPROXY_EXIT", "process exited with token=do-not-store", {
      stderr: "private_key=do-not-store\nwireproxy failed",
    });

    expect(record.response.error).toBe("process exited with token=[redacted]");
    expect(record.response.stderr).toBe("private_key=[redacted]\nwireproxy failed");
  });

  it("persists diagnostics under the WARP provider even when request observability is disabled", async () => {
    await warp.logWarpDiagnostic("READINESS", "ECONNREFUSED", { port: 42901 });

    let result;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      result = await db.getRequestDetails({ provider: "warp", pageSize: 20 });
      if (result.details.some((detail) => detail.model === "READINESS")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(result.details).toContainEqual(expect.objectContaining({
      provider: "warp",
      model: "READINESS",
      status: "error",
      response: expect.objectContaining({ error: "ECONNREFUSED" }),
    }));
    expect(await db.getDistinctProviders()).toContain("warp");
  });
});
