// The routing/diagnostic `context` must survive persistence untruncated even
// when the four payload fields are cut, and one `requestId` must return every
// attempt of the same client request together (the 429 → hop-retry → 200 chain).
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
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ctx-detail-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  // 1 KB budget + immediate flush keeps the truncation case small and deterministic.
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

const bigBody = "x".repeat(5000);

function attempt(id, ctx) {
  return {
    id,
    provider: "opencode",
    model: "mimo-v2.6-flash-free",
    status: ctx.attempt === 1 ? "error" : "success",
    tokens: {},
    request: { messages: [{ role: "user", content: bigBody }] },
    providerRequest: { messages: [{ role: "user", content: bigBody }] },
    response: ctx.attempt === 1 ? { error: "FreeUsageLimitError", status: 429 } : { content: "ok" },
    context: ctx,
  };
}

describe("request detail context persistence", () => {
  it("keeps context intact while the payload fields are truncated", async () => {
    const ctx = {
      requestId: "req_chain_a",
      attempt: 1,
      hops: { warp: 0, tor: 0 },
      egress: { type: "warp", port: 42901, identitySeq: 3, ip: "2a09:bac1:3480:628::1", block: "2a09:bac1:3480:628" },
      route: { proxyPoolId: "pool-1", proxyUrl: "http://127.0.0.1:42901", transport: "adapter", verified: true },
      identity: { session: "ses_abc", envDir: "/h/opencode-projects/project-x-g1", envGeneration: 1 },
    };
    await saveDetail(attempt("ctx-truncated", ctx));

    const got = await db.getRequestDetailById("ctx-truncated");
    expect(got.request._truncated).toBe(true);
    expect(got.context).toEqual(ctx);
  });

  it("returns every attempt of one requestId together, oldest first is not assumed", async () => {
    const base = {
      requestId: "req_chain_b",
      hops: { warp: 0, tor: 0 },
      egress: { type: "warp", port: 42901, identitySeq: 3, ip: "2a09:bac1:3480:628::1", block: "2a09:bac1:3480:628" },
      route: { proxyUrl: "http://127.0.0.1:42901", transport: "adapter" },
      identity: { session: "ses_abc", envGeneration: 1 },
    };
    await saveDetail(attempt("ctx-b1", { ...base, attempt: 1 }));
    await saveDetail(attempt("ctx-b2", {
      ...base,
      attempt: 2,
      hops: { warp: 1, tor: 0 },
      egress: { ...base.egress, identitySeq: 4, ip: "2a09:bac5::2" },
      identity: { session: "ses_def", envGeneration: 2 },
    }));
    // An unrelated request must not leak into the chain.
    await saveDetail(attempt("ctx-other", { ...base, requestId: "req_other", attempt: 1 }));

    const { details, pagination } = await db.getRequestDetails({ requestId: "req_chain_b", pageSize: 10 });
    expect(pagination.totalItems).toBe(2);
    expect(details.map((d) => d.context.attempt).sort()).toEqual([1, 2]);
    // The flip is attributable: seq moved and the env generation rotated.
    const byAttempt = Object.fromEntries(details.map((d) => [d.context.attempt, d]));
    expect(byAttempt[2].context.egress.identitySeq).toBeGreaterThan(byAttempt[1].context.egress.identitySeq);
    expect(byAttempt[2].context.identity.envGeneration).toBe(2);
    expect(byAttempt[1].status).toBe("error");
    expect(byAttempt[2].status).toBe("success");
  });
});
