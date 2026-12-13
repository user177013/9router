import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let tempDir;
let warp;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-warp-heal-"));
  process.env.DATA_DIR = tempDir;
  warp = await import("../../src/lib/warp/index.js");
});

afterAll(async () => {
  await warp.stop?.();
  delete process.env.DATA_DIR;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("healWarpAfterTransportFailure gating", () => {
  it("is exported and never rejects on the no-op paths", async () => {
    expect(typeof warp.healWarpAfterTransportFailure).toBe("function");
    await expect(warp.healWarpAfterTransportFailure(null)).resolves.toBe(false);
    await expect(warp.healWarpAfterTransportFailure(undefined)).resolves.toBe(false);
  });

  it("no-ops for a non-active (draining) slot", async () => {
    const other = warp.getActiveWarpPort() + 1;
    await expect(warp.healWarpAfterTransportFailure(other)).resolves.toBe(false);
    expect(warp.getStatus().lastHealAt).toBeNull();
  });

  it("no-ops when no tunnel child is registered, without consuming the cooldown", async () => {
    // A missing child is ensureStarted()'s boot problem; heal must not race
    // it, spawn anything, or burn the heal cooldown on a no-op.
    await expect(warp.healWarpAfterTransportFailure(warp.getActiveWarpPort())).resolves.toBe(false);
    expect(warp.getStatus().running).toBe(false);
    expect(warp.getStatus().healing).toBe(false);
    expect(warp.getStatus().lastHealAt).toBeNull();
  });

  it("coalesces concurrent calls on the no-op path", async () => {
    const active = warp.getActiveWarpPort();
    const results = await Promise.all([
      warp.healWarpAfterTransportFailure(active),
      warp.healWarpAfterTransportFailure(active),
      warp.healWarpAfterTransportFailure(active),
    ]);
    expect(results).toEqual([false, false, false]);
    expect(warp.getStatus().running).toBe(false);
  });
});
