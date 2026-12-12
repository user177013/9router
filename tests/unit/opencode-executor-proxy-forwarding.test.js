// The executor must forward the proxy URL it is handed by proxyAwareFetch.
// Isolated from the transport tests: mocking opencodeTlsClient.js here would
// otherwise replace the real module under test in sibling suites.
import { describe, it, expect, vi, beforeEach } from "vitest";

describe("opencode executor forwards the resolved proxy", () => {
  // Generous timeout: the dynamic import + streaming drain inside this test
  // can exceed the default 5s when suites run in parallel.
  it("passes the proxy URL through to opencodeTlsFetch", async () => {
    const { tlsFetchMock } = vi.hoisted(() => ({ tlsFetchMock: vi.fn() }));
    vi.mock("../../open-sse/services/opencodeTlsClient.js", () => ({
      opencodeTlsFetch: tlsFetchMock,
      OpencodeTlsUnavailableError: class extends Error {},
    }));
    vi.mock("../../open-sse/utils/opencodeCliRunner.js", () => ({
      findOpencodeBinary: () => null,
      formatOpencodeCliPrompt: () => "",
      executeOpencodeCli: vi.fn(),
    }));
    tlsFetchMock.mockResolvedValue(new Response("ok", { status: 200 }));
    // execute() awaits the OpenCode version poll via global fetch; stay offline.
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url, init) =>
      String(url).includes("/repos/anomalyco/opencode/releases/latest")
        ? new Response(JSON.stringify({ tag_name: "v2.5.1" }), { status: 200, headers: { "content-type": "application/json" } })
        : originalFetch(url, init)));

    const { OpenCodeExecutor } = await import("../../open-sse/executors/opencode.js");
    const exec = new OpenCodeExecutor("opencode", { baseUrl: "https://opencode.ai" });

    try {
      await exec.execute({
        model: "oc/gpt-oss-120b",
        body: { messages: [{ role: "user", content: "hi" }] },
        stream: true,
        credentials: {},
        proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: "socks5://127.0.0.1:9050" },
      });
    } catch {
      // execute() talks to the real network upstream; the wiring assertion is
      // on the adapter call below, not on its outcome.
    }

    expect(tlsFetchMock).toHaveBeenCalled();
    expect(tlsFetchMock.mock.calls[0][2].proxyUrl).toBe("socks5://127.0.0.1:9050");
    vi.unstubAllGlobals();
    vi.doUnmock("../../open-sse/services/opencodeTlsClient.js");
  }, 20000);
});
