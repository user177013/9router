// The <env> working directory is an upstream quota identity (live A/B probe
// 2026-12-13: same IP/session/body, only the stamped cwd differed -> 200 vs
// 429 FreeUsageLimitError). Synthesized dirs are minted per downstream
// identity and rotated on quota rejection; dirs taken from the caller's own
// prompt are reused verbatim and never rotated.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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

const { OpenCodeExecutor } = await import("../../open-sse/executors/opencode.js");
const { resolveEnvWorkingDir, forgetSyntheticEnvDir } = await import("../../open-sse/utils/opencodeFingerprint.js");

const originalFetch = globalThis.fetch;
function stubOpencodeVersionPoll() {
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    if (String(url).includes("/repos/anomalyco/opencode/releases/latest")) {
      return new Response(JSON.stringify({ tag_name: "v2.5.1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(url, init);
  }));
}

const OVERLOAD = JSON.stringify({
  error: { type: "server_error", message: "The inference service is overloaded. Please try again later." },
});
const FREE_USAGE = JSON.stringify({
  type: "error",
  error: { type: "FreeUsageLimitError", message: "Free usage limit reached. Please try again later." },
});

function upstream(status, body) {
  return {
    response: new Response(body, { status, headers: { "content-type": "application/json" } }),
  };
}

describe("resolveEnvWorkingDir", () => {
  let n = 0;
  const creds = () => ({ rawHeaders: { authorization: `Bearer envdir-test-${n++}` } });

  it("mints a stable synthetic dir per identity, distinct across identities", () => {
    const a = creds();
    const b = creds();
    const first = resolveEnvWorkingDir({ messages: [{ role: "user", content: "hi" }] }, a);
    const again = resolveEnvWorkingDir({ messages: [{ role: "user", content: "hi" }] }, a);
    const other = resolveEnvWorkingDir({ messages: [{ role: "user", content: "hi" }] }, b);
    expect(first.synthetic).toBe(true);
    expect(again.workingDir).toBe(first.workingDir);
    expect(other.workingDir).not.toBe(first.workingDir);
  });

  it("falls back to process.cwd() without credentials", () => {
    const resolved = resolveEnvWorkingDir({ messages: [{ role: "user", content: "hi" }] }, null);
    expect(resolved).toEqual({ workingDir: process.cwd(), synthetic: false });
  });

  it("reuses a Claude-style primary working directory from the system prompt", () => {
    const body = {
      messages: [
        { role: "system", content: "You are Claude.\nPrimary working directory: /work/proj-x\nMore text." },
        { role: "user", content: "hi" },
      ],
    };
    expect(resolveEnvWorkingDir(body, creds())).toEqual({ workingDir: "/work/proj-x", synthetic: false });
  });

  it("reuses a Codex <cwd> from the first user message", () => {
    const body = {
      messages: [
        { role: "user", content: "<environment_context>\n  <cwd>/work/proj-y</cwd>\n</environment_context>\nhi" },
      ],
    };
    expect(resolveEnvWorkingDir(body, creds())).toEqual({ workingDir: "/work/proj-y", synthetic: false });
  });

  it("returns null for a genuine client already carrying an <env> block", () => {
    const body = {
      messages: [
        { role: "system", content: "x\n\n<env>\n  Working directory: /real/proj\n</env>" },
        { role: "user", content: "hi" },
      ],
    };
    expect(resolveEnvWorkingDir(body, creds())).toBeNull();
  });
});

describe("forgetSyntheticEnvDir", () => {
  let n = 0;

  it("rotates only by current value; stale and downstream dirs are untouched", () => {
    const c = { rawHeaders: { authorization: `Bearer envdir-rotate-${n++}` } };
    const body = { messages: [{ role: "user", content: "hi" }] };
    const first = resolveEnvWorkingDir(body, c);

    expect(forgetSyntheticEnvDir(first.workingDir)).toBe(true);
    const rotated = resolveEnvWorkingDir(body, c);
    expect(rotated.workingDir).not.toBe(first.workingDir);
    expect(rotated.workingDir).toContain("-g1");

    // Stale value (a concurrent request already rotated) must not rotate again.
    expect(forgetSyntheticEnvDir(first.workingDir)).toBe(false);
    expect(resolveEnvWorkingDir(body, c).workingDir).toBe(rotated.workingDir);

    // A caller-owned dir was never stored, so it cannot be rotated.
    expect(forgetSyntheticEnvDir("/some/downstream/proj")).toBe(false);
  });
});

describe("OpenCodeExecutor env-dir rotation", () => {
  const envDirOf = (call) => call[0].credentials._opencodeEnvDir;
  const envSyntheticOf = (call) => call[0].credentials._opencodeEnvSynthetic;
  let creds;
  let n = 0;

  beforeEach(() => {
    stubOpencodeVersionPoll();
    baseExecuteMock.mockReset();
    creds = { rawHeaders: { authorization: `Bearer envdir-exec-${n++}` } };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function run(credentials = creds, body = { messages: [{ role: "user", content: "hi" }] }) {
    return new OpenCodeExecutor().execute({
      model: "deepseek-v4.1-flash-free",
      body,
      stream: true,
      credentials,
    });
  }

  it("rotates the synthetic env dir after a quota 429 so the next request re-mints", async () => {
    baseExecuteMock
      .mockResolvedValueOnce(upstream(429, FREE_USAGE))
      .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));

    const first = await run();
    expect(first.response.status).toBe(429);
    await run();

    const [a, b] = baseExecuteMock.mock.calls;
    expect(envDirOf(a)).toBeTruthy();
    expect(envSyntheticOf(a)).toBe(true);
    expect(envDirOf(b)).not.toBe(envDirOf(a));
  });

  it("keeps the env dir through overload retries", async () => {
    vi.useFakeTimers();
    try {
      baseExecuteMock
        .mockResolvedValueOnce(upstream(429, OVERLOAD))
        .mockResolvedValueOnce(upstream(200, "data: ok\n\n"))
        .mockResolvedValueOnce(upstream(200, "data: ok\n\n"));
      const executor = new OpenCodeExecutor();
      const call = () => {
        const pending = executor.execute({
          model: "deepseek-v4.1-flash-free",
          body: { messages: [{ role: "user", content: "hi" }] },
          stream: true,
          credentials: creds,
        });
        return vi.advanceTimersByTimeAsync(60_000).then(() => pending);
      };
      await call();
      await call();
      const dirs = baseExecuteMock.mock.calls.map(envDirOf);
      expect(new Set(dirs).size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps the resolved synthetic dir into the env block, and the rotated dir after forget", () => {
    const executor = new OpenCodeExecutor();
    const body = () => ({ messages: [{ role: "user", content: "hi" }] });

    const prepared1 = executor.prepareRequestCredentials({ body: body(), credentials: creds });
    const out1 = executor.transformRequest("deepseek-v4.1-flash-free", body(), true, prepared1);
    expect(prepared1._opencodeEnvSynthetic).toBe(true);
    expect(out1.messages[0].content).toContain(`Working directory: ${prepared1._opencodeEnvDir}`);

    expect(forgetSyntheticEnvDir(prepared1._opencodeEnvDir)).toBe(true);
    const prepared2 = executor.prepareRequestCredentials({ body: body(), credentials: creds });
    expect(prepared2._opencodeEnvDir).not.toBe(prepared1._opencodeEnvDir);
    const out2 = executor.transformRequest("deepseek-v4.1-flash-free", body(), true, prepared2);
    expect(out2.messages[0].content).toContain(`Working directory: ${prepared2._opencodeEnvDir}`);
  });

  it("stamps the downstream cwd when the client states one and rotates nothing", async () => {
    baseExecuteMock.mockResolvedValue(upstream(429, FREE_USAGE));
    const body = {
      messages: [
        { role: "system", content: "Primary working directory: /work/downstream-proj" },
        { role: "user", content: "hi" },
      ],
    };
    await run(creds, structuredClone(body));
    const [call] = baseExecuteMock.mock.calls;
    expect(call[0].credentials._opencodeEnvDir).toBe("/work/downstream-proj");
    expect(call[0].credentials._opencodeEnvSynthetic).toBe(false);
    // Rotation must be a no-op for caller-owned dirs: still stamped next time.
    await run(creds, structuredClone(body));
    expect(baseExecuteMock.mock.calls[1][0].credentials._opencodeEnvDir).toBe("/work/downstream-proj");
  });

  it("leaves a genuine <env>-carrying client alone (no synthetic dir stamped)", async () => {
    baseExecuteMock.mockResolvedValue(upstream(429, FREE_USAGE));
    const body = {
      messages: [
        { role: "system", content: "x\n\n<env>\n  Working directory: /real/proj\n</env>" },
        { role: "user", content: "hi" },
      ],
    };
    await run(creds, body);
    await run(creds, body);
    for (const call of baseExecuteMock.mock.calls) {
      expect(envDirOf(call)).toBeUndefined();
      expect(envSyntheticOf(call)).toBeUndefined();
    }
  });
});
