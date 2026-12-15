// Manual OpenCode Free identity reset (provider screen): one action drops
// every minted session and rotates every synthesized <env> directory — the
// same pair the executor rotates automatically on quota rejection — and the
// version action forces the CLI-version poller instead of the ~12h cadence.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: { json: (body, init = {}) => Response.json(body, init) },
}));

const { baseExecuteMock } = vi.hoisted(() => ({ baseExecuteMock: vi.fn() }));

vi.mock("../../open-sse/executors/base.js", () => ({
  BaseExecutor: class {
    async execute(args) {
      return baseExecuteMock(args);
    }
  },
}));

vi.mock("../../open-sse/services/opencodeTlsClient.js", () => ({
  opencodeTlsFetch: vi.fn(),
}));

const { stableSessionId, resetOpencodeSessions, opencodeSessionCounts } = await import(
  "../../open-sse/executors/opencode.js"
);
const { resolveEnvWorkingDir, syntheticEnvDirCount } = await import(
  "../../open-sse/utils/opencodeFingerprint.js"
);
const { GET, POST } = await import("../../src/app/api/providers/[id]/opencode-identity/route.js");

const originalFetch = globalThis.fetch;
let n = 0;
const creds = () => ({ rawHeaders: { authorization: `Bearer identity-route-test-${n++}` } });
const params = (id = "opencode") => ({ id });

function postReq(action) {
  return new Request("http://localhost/api/providers/opencode/opencode-identity", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(action === undefined ? {} : { action }),
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
});

describe("opencode-identity route", () => {
  it("reset-identity drops minted sessions and rotates synthesized env dirs", async () => {
    resetOpencodeSessions();
    const c = creds();
    const body = { messages: [{ role: "user", content: "hi" }] };
    const sessionBefore = stableSessionId(c);
    const envBefore = resolveEnvWorkingDir(body, c);
    const sessionsBefore = opencodeSessionCounts();
    const envCountBefore = syntheticEnvDirCount();
    expect(envBefore.synthetic).toBe(true);

    const getRes = await GET(new Request("http://localhost/"), { params: params() });
    const state = await getRes.json();
    expect(state.sessions).toEqual(sessionsBefore);
    expect(state.envDirs).toBe(envCountBefore);
    expect(state.version.version).toMatch(/^\d+\.\d+\.\d+$/);

    const res = await POST(postReq("reset-identity"), { params: params() });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.sessionsReset).toBeGreaterThanOrEqual(1);
    expect(data.envDirsReset).toBeGreaterThanOrEqual(1);
    expect(opencodeSessionCounts()).toEqual({ stable: 0, translated: 0 });

    // The next lookups mint fresh identities under the same client identity.
    expect(stableSessionId(c)).not.toBe(sessionBefore);
    const envAfter = resolveEnvWorkingDir(body, c);
    expect(envAfter.workingDir).not.toBe(envBefore.workingDir);
    expect(envAfter.workingDir).toContain("-g1");

    // A second reset has no sessions left to drop but rotates env dirs again.
    const res2 = await POST(postReq("reset-identity"), { params: params() });
    const data2 = await res2.json();
    expect(data2.sessionsReset).toBe(1); // the re-minted stable session above
    expect(data2.envDirsReset).toBeGreaterThanOrEqual(1);
    expect(resolveEnvWorkingDir(body, c).workingDir).toContain("-g2");
  });

  it("fetch-version forces a poll and returns the new state", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ tag_name: "v2.9.9" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )));
    const res = await POST(postReq("fetch-version"), { params: params() });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.version.version).toBe("2.9.9");
    expect(data.version.source).toBe("live");
  });

  it("rejects other providers and unknown actions", async () => {
    const getRes = await GET(new Request("http://localhost/"), { params: params("kimi") });
    expect(getRes.status).toBe(404);

    const postRes = await POST(postReq("reset-identity"), { params: params("kimi") });
    expect(postRes.status).toBe(404);

    const badRes = await POST(postReq("nope"), { params: params() });
    expect(badRes.status).toBe(400);
    await expect(badRes.json()).resolves.toMatchObject({ error: "Unknown action" });
  });
});
