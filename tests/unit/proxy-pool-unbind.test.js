/**
 * "Unbind from all providers" on the Proxy Pools screen: one action must detach
 * a pool from every place that references it — per-connection bindings
 * (providerSpecificData.proxyPoolId) and provider-level keyless pins
 * (settings.providerStrategies[providerId].proxyPoolId) — while leaving
 * unrelated bindings and sibling strategy keys intact.
 *
 * Runs the real route + real SQLite DB in an isolated DATA_DIR.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init) => ({ status: init?.status || 200, body, json: async () => body }),
  },
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let unbindPOST;
let poolsGET;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-unbind-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ POST: unbindPOST } = await import("../../src/app/api/proxy-pools/[id]/unbind/route.js"));
  ({ GET: poolsGET } = await import("../../src/app/api/proxy-pools/route.js"));
});

afterAll(async () => {
  try {
    const { getAdapter } = await import("@/lib/db/driver.js");
    (await getAdapter()).close();
  } catch {}
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const unbind = (id) =>
  unbindPOST(
    new Request(`http://localhost/api/proxy-pools/${id}/unbind`, { method: "POST" }),
    { params: Promise.resolve({ id }) },
  );

const listPools = async () => {
  const res = await poolsGET(
    new Request("http://localhost/api/proxy-pools?includeUsage=true", { method: "GET" }),
  );
  return res.body.proxyPools;
};

async function seed() {
  const poolA = await db.createProxyPool({ name: "pool-a", proxyUrl: "http://127.0.0.1:1001" });
  const poolB = await db.createProxyPool({ name: "pool-b", proxyUrl: "http://127.0.0.1:1002" });

  const connA1 = await db.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-a1",
    email: "a1@example.com",
    providerSpecificData: { proxyPoolId: poolA.id, connectionProxyUrl: "http://legacy:8080", foo: "keep-me" },
  });
  const connA2 = await db.createProviderConnection({
    provider: "codex",
    authType: "apikey",
    name: "codex-a2",
    providerSpecificData: { proxyPoolId: poolA.id },
  });
  const connB1 = await db.createProviderConnection({
    provider: "claude",
    authType: "oauth",
    name: "claude-b1",
    email: "b1@example.com",
    providerSpecificData: { proxyPoolId: poolB.id },
  });
  const connNone = await db.createProviderConnection({
    provider: "github",
    authType: "apikey",
    name: "github-none",
    providerSpecificData: { foo: "no-proxy" },
  });

  await db.updateSettings({
    providerStrategies: {
      tavily: { proxyPoolId: poolA.id, rotateStrategy: "round-robin" },
      searxng: { proxyPoolId: poolA.id },
      openrouter: { proxyPoolId: poolB.id, fallbackStrategy: "round-robin" },
    },
  });

  return { poolA, poolB, connA1, connA2, connB1, connNone };
}

describe("POST /api/proxy-pools/[id]/unbind", () => {
  it("detaches a pool from every connection and provider pin, keeping everything else", async () => {
    const { poolA, poolB, connA1, connA2, connB1, connNone } = await seed();

    const before = await listPools();
    const poolABefore = before.find((p) => p.id === poolA.id);
    expect(poolABefore.boundConnectionCount).toBe(2);
    expect(poolABefore.boundStrategyCount).toBe(2);
    expect(poolABefore.boundCount).toBe(4);

    const res = await unbind(poolA.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      unboundConnections: 2,
      unboundProviders: 2,
      unboundTotal: 4,
    });

    const a1 = await db.getProviderConnectionById(connA1.id);
    expect(a1.providerSpecificData).toEqual({ connectionProxyUrl: "http://legacy:8080", foo: "keep-me" });

    const a2 = await db.getProviderConnectionById(connA2.id);
    expect(a2.providerSpecificData?.proxyPoolId).toBeUndefined();

    const b1 = await db.getProviderConnectionById(connB1.id);
    expect(b1.providerSpecificData.proxyPoolId).toBe(poolB.id);

    const none = await db.getProviderConnectionById(connNone.id);
    expect(none.providerSpecificData).toEqual({ foo: "no-proxy" });

    const settings = await db.getSettings();
    expect(settings.providerStrategies).toEqual({
      tavily: { rotateStrategy: "round-robin" },
      openrouter: { proxyPoolId: poolB.id, fallbackStrategy: "round-robin" },
    });

    const after = await listPools();
    const poolAAfter = after.find((p) => p.id === poolA.id);
    expect(poolAAfter.boundConnectionCount).toBe(0);
    expect(poolAAfter.boundStrategyCount).toBe(0);
    expect(poolAAfter.boundCount).toBe(0);
    expect(poolAAfter.boundProviders).toEqual([]);

    const poolBAfter = after.find((p) => p.id === poolB.id);
    expect(poolBAfter.boundConnectionCount).toBe(1);
    expect(poolBAfter.boundStrategyCount).toBe(1);
  });

  it("returns 404 for an unknown pool", async () => {
    const res = await unbind("does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Proxy pool not found");
  });
});
