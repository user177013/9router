import { NextResponse } from "next/server";
import { getProxyPoolById, updateProxyPool } from "@/models";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { isWarpTransportError } from "@/lib/warp/diagnostics.js";
import { isTorTransportError } from "@/lib/tor/diagnostics.js";
import { fetch as undiciFetch } from "undici";

async function testVercelRelay(relayUrl, timeoutMs = 10000) {
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(relayUrl, {
      method: "GET",
      headers: {
        "x-relay-target": "https://httpbin.org",
        "x-relay-path": "/get",
      },
      signal: controller.signal,
    });
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: err?.name === "AbortError" ? "Relay test timed out" : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

// POST /api/proxy-pools/[id]/test - Test proxy pool entry
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const proxyPool = await getProxyPoolById(id);

    if (!proxyPool) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    let testProxyUrlValue = proxyPool.proxyUrl;
    // Engine start failures carry a root-cause diagnosis; surface it instead of
    // letting the subsequent proxy dial produce a misleading ECONNREFUSED.
    let engineDiagnosis = null;
    let engineStartError = null;
    if (proxyPool.type === "warp") {
      // The stored WARP URL is just a pool marker. After a blue-green hop the
      // live tunnel may have moved to the sibling slot, so test the active URL
      // instead — otherwise the test dials the reaped marker port and fails
      // with ECONNREFUSED even though the tunnel is up on the sibling slot.
      // ensureStarted() resolves false (never throws) when boot fails, so
      // only override the URL when it actually reports a live tunnel.
      const { ensureStarted, getActiveWarpUrl, getStatus } = await import("@/lib/warp");
      try {
        if (await ensureStarted()) {
          testProxyUrlValue = getActiveWarpUrl();
        } else {
          const status = getStatus();
          engineDiagnosis = status?.diagnosis || null;
          engineStartError = status?.lastError || null;
          console.error(`[proxy-pool-test] WARP engine not running: ${engineStartError || "tunnel not ready"}`);
        }
      } catch (e) {
        console.error(`[proxy-pool-test] WARP engine start failed: ${e?.message || e}`);
      }
    } else if (proxyPool.type === "tor") {
      // Same marker pattern: the engine owns the live HTTPTunnelPort; testing
      // the stored URL would dial a port the engine may not be listening on.
      const { ensureStarted, getActiveTorUrl, getStatus } = await import("@/lib/tor");
      try {
        if (await ensureStarted()) {
          testProxyUrlValue = getActiveTorUrl();
        } else {
          const status = getStatus();
          engineDiagnosis = status?.diagnosis || null;
          engineStartError = status?.lastError || null;
          console.error(`[proxy-pool-test] Tor engine not running: ${engineStartError || "tunnel not ready"}`);
        }
      } catch (e) {
        console.error(`[proxy-pool-test] Tor engine start failed: ${e?.message || e}`);
      }
    }
    let result = proxyPool.type === "vercel" || proxyPool.type === "cloudflare" || proxyPool.type === "deno" || proxyPool.type === "netlify"
      ? await testVercelRelay(testProxyUrlValue)
      : await testProxyUrl({ proxyUrl: testProxyUrlValue });

    // WARP pools: a transport failure usually means the active slot's session
    // is stale while its child still looks alive (ensureStarted only checks
    // presence). Restart that slot once and retest, so the button recovers
    // instead of just deactivating the pool below. The timeout string is
    // testProxyUrl's collapse of an abort — a silent hang is the classic
    // dead-tunnel symptom, so it counts as a transport failure here. HTTP
    // error statuses (the proxy responded) never reach this branch.
    let healed = false;
    if (proxyPool.type === "warp" && !result.ok
      && (result.error === "Proxy test timed out" || isWarpTransportError({ message: result.error }))) {
      const { healWarpAfterTransportFailure, getActiveWarpPort, getActiveWarpUrl } = await import("@/lib/warp");
      healed = await healWarpAfterTransportFailure(getActiveWarpPort());
      if (healed) {
        result = await testProxyUrl({ proxyUrl: getActiveWarpUrl() });
      }
    }
    if (proxyPool.type === "tor" && !result.ok
      && (result.error === "Proxy test timed out" || isTorTransportError({ message: result.error }))) {
      const { healTorAfterTransportFailure, getActiveTorPort, getActiveTorUrl } = await import("@/lib/tor");
      healed = await healTorAfterTransportFailure(getActiveTorPort());
      if (healed) {
        result = await testProxyUrl({ proxyUrl: getActiveTorUrl() });
      }
    }
    const now = new Date().toISOString();

    // The engine's own diagnosis explains why the tunnel is down; the dial
    // error afterwards is only a symptom of that.
    const lastError = result.ok
      ? null
      : (engineDiagnosis?.title
        ? `${engineDiagnosis.title}${engineDiagnosis.detail ? `: ${engineDiagnosis.detail}` : ""}`
        : (engineStartError || result.error || `Proxy test failed with status ${result.status}`));

    await updateProxyPool(id, {
      testStatus: result.ok ? "active" : "error",
      lastTestedAt: now,
      lastError,
      isActive: result.ok,
    });

    return NextResponse.json({
      ok: result.ok,
      status: result.status,
      statusText: result.statusText || null,
      error: result.ok ? null : (engineDiagnosis?.title || result.error || null),
      diagnosis: result.ok ? null : (engineDiagnosis || null),
      elapsedMs: result.elapsedMs || 0,
      healed,
      testedAt: now,
    });
  } catch (error) {
    console.log("Error testing proxy pool:", error);
    return NextResponse.json({ error: "Failed to test proxy pool" }, { status: 500 });
  }
}
