import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Module-level cache + env pin are read at import (like claudeCliVersion.js),
// so every case starts from a freshly imported module.
const MODULE_PATH = "../../open-sse/utils/opencodeCliVersion.js";
const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const FLOOR = "2.6.4";

let nowMs;
const deps = () => ({ now: () => nowMs, random: () => 0 });

async function freshModule() {
  vi.resetModules();
  return import(MODULE_PATH);
}

function tagFetch(tag) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ tag_name: tag }),
  }));
}

beforeEach(() => {
  nowMs = 1_000_000;
  delete process.env.OPENCODE_CLI_VERSION;
  vi.resetModules();
});

afterEach(() => {
  delete process.env.OPENCODE_CLI_VERSION;
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("opencodeCliVersion resolver", () => {
  it("serves the fallback floor before any poll, and polls on first ensure", async () => {
    const mod = await freshModule();
    expect(mod.getOpencodeCliVersion()).toBe(FLOOR);
    expect(mod.buildOpencodeUa()).toBe(`opencode/latest/${FLOOR}/cli`);

    const fetchImpl = tagFetch("v2.6.5");
    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe("2.6.5");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mod.buildOpencodeUa()).toBe("opencode/latest/2.6.5/cli");
  });

  it("polls the GitHub latest-release endpoint with explicit headers", async () => {
    const mod = await freshModule();
    const fetchImpl = tagFetch("v2.6.5");
    await mod.ensureOpencodeCliVersion(fetchImpl, deps());

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.github.com/repos/anomalyco/opencode/releases/latest");
    expect(init.headers.Accept).toBe("application/vnd.github+json");
    expect(init.headers["User-Agent"]).toMatch(/^opencode\/latest\/2\.6\.4\/cli$/);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("compares versions numerically per component (2.10.0 beats the floor)", async () => {
    const mod = await freshModule();
    await expect(mod.ensureOpencodeCliVersion(tagFetch("v2.10.0"), deps())).resolves.toBe("2.10.0");
  });

  it("keeps the floor for an older valid tag but still schedules the ~12h check", async () => {
    const mod = await freshModule();
    const fetchImpl = tagFetch("v2.4.9");
    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe(FLOOR);

    nowMs += 12 * HOUR_MS - 1;
    await mod.ensureOpencodeCliVersion(fetchImpl, deps());
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nowMs += 1;
    await mod.ensureOpencodeCliVersion(fetchImpl, deps());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("staggers the 12h check by the injected jitter", async () => {
    const mod = await freshModule();
    const fetchImpl = tagFetch("v2.6.5");
    const jitterDeps = { now: () => nowMs, random: () => 0.5 };
    await mod.ensureOpencodeCliVersion(fetchImpl, jitterDeps);

    nowMs += 12 * HOUR_MS;
    await mod.ensureOpencodeCliVersion(fetchImpl, jitterDeps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nowMs += 30 * MIN_MS;
    await mod.ensureOpencodeCliVersion(fetchImpl, jitterDeps);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["v1 tag", tagFetch("v1.99.0")],
    ["short tag", tagFetch("v2.5")],
    ["missing tag_name", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }))],
    ["non-2xx", vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) }))],
    ["json failure", vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }))],
  ])("rejects %s: serves the floor and retries after the first backoff", async (_label, fetchImpl) => {
    const mod = await freshModule();
    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe(FLOOR);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nowMs += 10 * MIN_MS - 1;
    await mod.ensureOpencodeCliVersion(fetchImpl, deps());
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nowMs += 1;
    await mod.ensureOpencodeCliVersion(fetchImpl, deps());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("backs off exponentially (10m doubling, capped at 2h) and resets on success", async () => {
    const mod = await freshModule();
    let failing = true;
    const fetchImpl = vi.fn(async () => {
      if (failing) throw new Error("network down");
      return { ok: true, status: 200, json: async () => ({ tag_name: "v2.6.5" }) };
    });

    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe(FLOOR);
    for (const delayMs of [10 * MIN_MS, 20 * MIN_MS, 40 * MIN_MS, 80 * MIN_MS, 2 * HOUR_MS, 2 * HOUR_MS]) {
      const calls = fetchImpl.mock.calls.length;
      nowMs += delayMs - 1;
      await mod.ensureOpencodeCliVersion(fetchImpl, deps());
      expect(fetchImpl).toHaveBeenCalledTimes(calls);
      nowMs += 1;
      await mod.ensureOpencodeCliVersion(fetchImpl, deps());
      expect(fetchImpl).toHaveBeenCalledTimes(calls + 1);
    }

    failing = false;
    nowMs += 2 * HOUR_MS;
    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe("2.6.5");

    // Success reset the schedule: next check is the full cadence, not backoff.
    const calls = fetchImpl.mock.calls.length;
    nowMs += 12 * HOUR_MS - 1;
    await mod.ensureOpencodeCliVersion(fetchImpl, deps());
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it("never throws when no fetch function exists at all", async () => {
    const mod = await freshModule();
    const realFetch = globalThis.fetch;
    globalThis.fetch = undefined;
    try {
      await expect(mod.ensureOpencodeCliVersion(undefined, deps())).resolves.toBe(FLOOR);
      // The failure scheduled a backoff instead of throwing on the next call too.
      await expect(mod.ensureOpencodeCliVersion(undefined, deps())).resolves.toBe(FLOOR);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("env pin disables lookup entirely", async () => {
    process.env.OPENCODE_CLI_VERSION = "3.1.4";
    const mod = await freshModule();
    const fetchImpl = tagFetch("v9.9.9");

    expect(mod.getOpencodeCliVersion()).toBe("3.1.4");
    expect(mod.buildOpencodeUa()).toBe("opencode/latest/3.1.4/cli");
    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe("3.1.4");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("ignores a malformed env pin", async () => {
    process.env.OPENCODE_CLI_VERSION = "3.1";
    const mod = await freshModule();
    const fetchImpl = tagFetch("v2.6.5");
    await expect(mod.ensureOpencodeCliVersion(fetchImpl, deps())).resolves.toBe("2.6.5");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("dedupes concurrent callers onto one inflight lookup", async () => {
    const mod = await freshModule();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return { ok: true, status: 200, json: async () => ({ tag_name: "v2.6.5" }) };
    });
    const otherFetch = tagFetch("v9.9.9");

    const first = mod.ensureOpencodeCliVersion(fetchImpl, deps());
    const second = mod.ensureOpencodeCliVersion(otherFetch, deps());
    release();
    await expect(first).resolves.toBe("2.6.5");
    await expect(second).resolves.toBe("2.6.5");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(otherFetch).not.toHaveBeenCalled();
  });

  it("refreshOpencodeCliVersion bypasses the ~12h schedule and updates state", async () => {
    const mod = await freshModule();
    const firstFetch = tagFetch("v2.6.5");
    await mod.ensureOpencodeCliVersion(firstFetch, deps());

    const secondFetch = tagFetch("v2.7.0");
    await expect(mod.refreshOpencodeCliVersion(secondFetch, deps())).resolves.toBe("2.7.0");
    expect(secondFetch).toHaveBeenCalledTimes(1);

    const state = mod.getOpencodeCliVersionState();
    expect(state.version).toBe("2.7.0");
    expect(state.source).toBe("live");
    expect(state.liveVersion).toBe("2.7.0");
    expect(state.pinned).toBe(false);
    expect(state.checking).toBe(false);
    expect(state.lastCheckedAt).toBe(new Date(nowMs).toISOString());
    expect(state.nextCheckAt).not.toBeNull();
  });

  it("reports fallback state before any poll, and keeps the version on a failed refresh", async () => {
    const mod = await freshModule();
    const before = mod.getOpencodeCliVersionState();
    expect(before.version).toBe(FLOOR);
    expect(before.source).toBe("fallback");
    expect(before.liveVersion).toBeNull();
    expect(before.lastCheckedAt).toBeNull();

    const failingFetch = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await expect(mod.refreshOpencodeCliVersion(failingFetch, deps())).resolves.toBe(FLOOR);
    const after = mod.getOpencodeCliVersionState();
    expect(after.version).toBe(FLOOR);
    expect(after.failureCount).toBe(1);
    expect(after.lastCheckedAt).toBe(new Date(nowMs).toISOString());
  });

  it("refresh is a no-op under an env pin", async () => {
    process.env.OPENCODE_CLI_VERSION = "3.1.4";
    const mod = await freshModule();
    const fetchImpl = tagFetch("v2.6.5");
    await expect(mod.refreshOpencodeCliVersion(fetchImpl, deps())).resolves.toBe("3.1.4");
    expect(fetchImpl).not.toHaveBeenCalled();
    const state = mod.getOpencodeCliVersionState();
    expect(state.pinned).toBe(true);
    expect(state.pinnedVersion).toBe("3.1.4");
    expect(state.source).toBe("pinned");
  });

  it("a freshly imported module polls again (the restart guarantee)", async () => {
    const first = await freshModule();
    const firstFetch = tagFetch("v2.6.5");
    await first.ensureOpencodeCliVersion(firstFetch, deps());
    expect(firstFetch).toHaveBeenCalledTimes(1);

    const second = await freshModule();
    expect(second.getOpencodeCliVersion()).toBe(FLOOR);
    const secondFetch = tagFetch("v2.7.0");
    await expect(second.ensureOpencodeCliVersion(secondFetch, deps())).resolves.toBe("2.7.0");
    expect(secondFetch).toHaveBeenCalledTimes(1);
  });
});
