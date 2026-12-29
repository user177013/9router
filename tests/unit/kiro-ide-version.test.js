// Kiro's client-version gate rejects a stale advertised IDE build with
// 403/400 "This version of Kiro is no longer supported" / FEATURE_NOT_SUPPORTED.
// The advertised build must track Kiro's own update feed, never move backwards,
// recheck when the gate fires, and never ban/cool the account for it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MODULE_PATH = "../../open-sse/utils/kiroIdeVersion.js";
const FEED_URL = "https://prod.download.desktop.kiro.dev/stable/metadata-linux-x64-stable.json";
const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const FLOOR = "1.7.76";

let nowMs;

async function freshModule() {
  vi.resetModules();
  return import(MODULE_PATH);
}

function feedFetch(version) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ currentRelease: version }),
  }));
}

const depsFor = (fetchImpl = undefined) => ({ now: () => nowMs, ...(fetchImpl ? { fetch: fetchImpl } : {}) });

beforeEach(() => {
  nowMs = 1_000_000;
  delete process.env.KIRO_IDE_VERSION;
  vi.resetModules();
});

afterEach(() => {
  delete process.env.KIRO_IDE_VERSION;
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("kiroIdeVersion resolver", () => {
  it("serves the bundled floor before any poll and polls the official feed on first ensure", async () => {
    const mod = await freshModule();
    expect(mod.getKiroIdeVersion()).toBe(FLOOR);
    expect(mod.KIRO_IDE_FALLBACK_VERSION).toBe(FLOOR);

    const fetchImpl = feedFetch("1.8.0");
    await expect(mod.ensureKiroIdeVersion(fetchImpl, depsFor())).resolves.toBe("1.8.0");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(FEED_URL);
    expect(init.headers.Accept).toBe("application/json");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(mod.getKiroIdeVersion()).toBe("1.8.0");
  });

  it("compares versions numerically per component (1.10.0 beats 1.9.0)", async () => {
    const mod = await freshModule();
    await expect(mod.ensureKiroIdeVersion(feedFetch("1.10.0"), depsFor())).resolves.toBe("1.10.0");
  });

  it("never moves backwards on an older or malformed currentRelease", async () => {
    const mod = await freshModule();
    await mod.ensureKiroIdeVersion(feedFetch("1.8.0"), depsFor());
    nowMs += 25 * HOUR_MS;
    await expect(mod.ensureKiroIdeVersion(feedFetch("1.7.90"), depsFor())).resolves.toBe("1.8.0");
    nowMs += 25 * HOUR_MS;
    await expect(mod.ensureKiroIdeVersion(feedFetch("not-a-version"), depsFor())).resolves.toBe("1.8.0");
  });

  it("keeps the floor for a valid release older than the floor", async () => {
    const mod = await freshModule();
    await expect(mod.ensureKiroIdeVersion(feedFetch("1.4.178"), depsFor())).resolves.toBe(FLOOR);
  });

  it("re-reads the feed on a 24h cadence, not on every ensure", async () => {
    const mod = await freshModule();
    const fetchImpl = feedFetch("1.8.0");
    await mod.ensureKiroIdeVersion(fetchImpl, depsFor());
    nowMs += 24 * HOUR_MS - 1;
    await mod.ensureKiroIdeVersion(fetchImpl, depsFor());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    nowMs += 1;
    await mod.ensureKiroIdeVersion(fetchImpl, depsFor());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps the last known version and retries in 10 minutes after a failure", async () => {
    const mod = await freshModule();
    const failing = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    await expect(mod.ensureKiroIdeVersion(failing, depsFor())).resolves.toBe(FLOOR);
    nowMs += 10 * MIN_MS - 1;
    await mod.ensureKiroIdeVersion(failing, depsFor());
    expect(failing).toHaveBeenCalledTimes(1);
    nowMs += 1;
    await mod.ensureKiroIdeVersion(failing, depsFor());
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("throws nothing when the fetch rejects", async () => {
    const mod = await freshModule();
    const rejecting = vi.fn(async () => { throw new Error("ECONNRESET"); });
    await expect(mod.ensureKiroIdeVersion(rejecting, depsFor())).resolves.toBe(FLOOR);
  });

  it("KIRO_IDE_VERSION pins a version and disables the lookup", async () => {
    process.env.KIRO_IDE_VERSION = "9.9.9";
    const mod = await freshModule();
    const fetchImpl = feedFetch("1.8.0");
    expect(mod.getKiroIdeVersion()).toBe("9.9.9");
    await expect(mod.ensureKiroIdeVersion(fetchImpl, depsFor())).resolves.toBe("9.9.9");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("kiroIdeVersion version-gate detection", () => {
  it.each([
    '{"message":"This version of Kiro is no longer supported. Please update to the latest version of Kiro to continue."}',
    '{"reason":"FEATURE_NOT_SUPPORTED"}',
    '{"error":{"code":"FEATURE_NOT_SUPPORTED","message":"nope"}}',
  ])("recognises %s", async (body) => {
    const mod = await freshModule();
    expect(mod.isKiroVersionGateMessage(body)).toBe(true);
  });

  it.each([
    "",
    '{"message":"Too many requests","reason":"USER_REQUEST_RATE_EXCEEDED"}',
    '{"message":"Improperly formed request.","reason":"REQUEST_BODY_INVALID"}',
  ])("does not match %s", async (body) => {
    const mod = await freshModule();
    expect(mod.isKiroVersionGateMessage(body)).toBe(false);
  });

  it("rechecks the feed immediately on a gate hit, throttled to once per 10 minutes", async () => {
    const mod = await freshModule();
    const fetchImpl = feedFetch("1.8.0");
    const gate = '{"message":"This version of Kiro is no longer supported"}';

    expect(mod.noteKiroVersionGate(gate, null, depsFor(fetchImpl))).toBe(true);
    await vi.waitFor(() => expect(mod.getKiroIdeVersion()).toBe("1.8.0"));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nowMs += 5 * MIN_MS;
    mod.noteKiroVersionGate(gate, null, depsFor(fetchImpl));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    nowMs += 5 * MIN_MS;
    mod.noteKiroVersionGate(gate, null, depsFor(fetchImpl));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
  });

  it("ignores non-gate bodies", async () => {
    const mod = await freshModule();
    const fetchImpl = feedFetch("1.8.0");
    expect(mod.noteKiroVersionGate('{"reason":"REQUEST_BODY_INVALID"}', null, depsFor(fetchImpl))).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rewrites the KiroIDE-<version> identity in headers to the live version", async () => {
    const mod = await freshModule();
    await mod.ensureKiroIdeVersion(feedFetch("1.8.0"), depsFor());

    const headers = {
      "User-Agent": "aws-sdk-js/1.0.0 ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererstreaming#1.0.0 m/E KiroIDE-1.4.154-abc123",
      "x-amz-user-agent": "aws-sdk-js/1.0.0 KiroIDE-1.4.154-abc123",
      Authorization: "Bearer keep-me",
    };
    expect(mod.hasKiroIdentityHeader(headers)).toBe(true);
    const out = mod.applyKiroIdeVersion(headers);
    expect(out["User-Agent"]).toContain("KiroIDE-1.8.0-abc123");
    expect(out["x-amz-user-agent"]).toBe("aws-sdk-js/1.0.0 KiroIDE-1.8.0-abc123");
    expect(out.Authorization).toBe("Bearer keep-me");
    expect(out["User-Agent"]).not.toContain("1.4.154");
  });

  it("rewrites the ACP User-Agent used by CreateResponse", async () => {
    const mod = await freshModule();
    await mod.ensureKiroIdeVersion(feedFetch("1.8.0"), depsFor());
    const { buildKiroIdeAcpUserAgent, buildKiroCreateResponseHeaders } = await import("../../open-sse/utils/kiroCreateResponse.js");
    expect(buildKiroIdeAcpUserAgent()).toBe("KiroIDE-1.8.0-KiroIDE/acp-client");
    expect(buildKiroCreateResponseHeaders({ credentials: { accessToken: "t" } })["User-Agent"])
      .toBe("KiroIDE-1.8.0-KiroIDE/acp-client");
  });
});

describe("kiroIdeVersion error classification", () => {
  it("treats the version-gate 403 as request-scoped instead of cooling the account", async () => {
    const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");
    const gate = JSON.stringify({
      message: "This version of Kiro is no longer supported. Please update to the latest version of Kiro to continue.",
    });
    expect(checkFallbackError(403, gate, 0, "kiro")).toEqual({
      shouldFallback: false,
      cooldownMs: 0,
      requestScoped: true,
    });
    expect(checkFallbackError(400, '{"reason":"FEATURE_NOT_SUPPORTED"}', 0, "kiro")).toEqual({
      shouldFallback: false,
      cooldownMs: 0,
      requestScoped: true,
    });
    // A genuine auth 403 still locks the account.
    expect(checkFallbackError(403, "bearer token invalid", 0, "kiro").shouldFallback).toBe(true);
  });
});

describe("KiroExecutor version-gate handling", () => {
  it("stops host fallback on a gate rejection and flags the response", async () => {
    const { KiroExecutor } = await import("../../open-sse/executors/kiro.js");
    const executor = new KiroExecutor();
    const gateBody = JSON.stringify({ message: "This version of Kiro is no longer supported." });
    const response = new Response(gateBody, { status: 403 });
    expect(await executor.beforeUpstreamRetry(response, { log: null })).toBe(false);
    expect(response._kiroVersionGate).toBe(true);
    await expect(response.text()).resolves.toBe(gateBody);
  });

  it("keeps host fallback for an ordinary 403", async () => {
    const { KiroExecutor } = await import("../../open-sse/executors/kiro.js");
    const executor = new KiroExecutor();
    const response = new Response('{"message":"bearer token invalid"}', { status: 403 });
    expect(await executor.beforeUpstreamRetry(response, { log: null })).toBe(true);
    expect(response._kiroVersionGate).toBeUndefined();
  });
});
