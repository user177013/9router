import { getProxyPoolById } from "@/models";
import { getSettings, getProxyPools } from "@/lib/localDb";

// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// ─── Proxy pool rotation state (in-memory) ─────────────────────────
const rotateState = new Map(); // providerId → { index }

/**
 * Pick one proxy pool ID from a list based on strategy.
 * round-robin: cycle sequentially (in-memory, resets on restart)
 * random:      uniform random pick
 * none/single: return first entry
 */
export function pickProxyPoolId(poolIds, strategy, providerId) {
  if (!poolIds || poolIds.length === 0) return null;
  if (poolIds.length === 1) return poolIds[0];

  if (strategy === "round-robin") {
    const state = rotateState.get(providerId) || { index: -1 };
    state.index = (state.index + 1) % poolIds.length;
    rotateState.set(providerId, state);
    return poolIds[state.index];
  }

  if (strategy === "random") {
    return poolIds[Math.floor(Math.random() * poolIds.length)];
  }

  return poolIds[0]; // "none" or unknown
}

/**
 * Normalize legacy proxy configuration.
 */
function normalizeLegacyProxy(providerSpecificData = {}) {
  const connectionProxyEnabled =
    providerSpecificData?.connectionProxyEnabled === true;

  const connectionProxyUrl = normalizeString(
    providerSpecificData?.connectionProxyUrl
  );

  const connectionNoProxy = normalizeString(
    providerSpecificData?.connectionNoProxy
  );

  return {
    connectionProxyEnabled,
    connectionProxyUrl,
    connectionNoProxy,
  };
}

/**
 * Resolve final proxy configuration.
 *
 * Priority:
 * 1. Proxy Pool
 * 2. Legacy Proxy
 * 3. No Proxy
 */
export async function resolveConnectionProxyConfig(
  providerSpecificData = {}
) {
  try {
    const proxyPoolIdRaw = normalizeString(
      providerSpecificData?.proxyPoolId
    );

    // "__none__" means explicitly disabled
    const proxyPoolId =
      proxyPoolIdRaw === "__none__" ? "" : proxyPoolIdRaw;

    const legacy = normalizeLegacyProxy(providerSpecificData);

    // A strict pool must keep its guarantee even when the pool itself is not
    // usable (inactive, or saved without a url). Otherwise the unusable-pool
    // path below reports strictProxy:false and the request silently leaves
    // over the direct IP — the leak strict mode exists to prevent (#4333).
    let poolStrictProxy = false;

    /**
     * -----------------------------
     * Proxy Pool Resolution
     * -----------------------------
     */
    if (proxyPoolId) {
      const proxyPool = await getProxyPoolById(proxyPoolId);

      const proxyUrl = normalizeString(proxyPool?.proxyUrl);
      const noProxy = normalizeString(proxyPool?.noProxy);

      const isValidPool =
        proxyPool &&
        proxyPool.isActive === true &&
        proxyUrl;

      poolStrictProxy = proxyPool?.strictProxy === true;

      if (isValidPool) {
        /**
         * WARP pool: the URL is just a "this is the WARP pool" marker. Route
         * through the *live* active slot instead (see src/lib/warp blue-green
         * cutover) — after a hop the active port differs from the stored URL.
         * Boot lazily on first use; failure falls through to the standard
         * branch (strictProxy decides whether that leaks direct).
         *
         * Tor pools are the same marker pattern: the engine owns a single
         * fixed HTTPTunnelPort, so resolve via the engine's live URL.
         */
        let effectiveProxyUrl = proxyUrl;
        if (proxyPool.type === "warp") {
          try {
            const { ensureStarted, getActiveWarpUrl, getStatus } = await import("@/lib/warp");
            // ensureStarted() resolves false (never throws) when boot fails;
            // only route via the active slot when a tunnel is actually live.
            if (await ensureStarted()) {
              effectiveProxyUrl = getActiveWarpUrl();
            } else {
              console.error(`[connectionProxy] WARP engine not running: ${getStatus()?.lastError || "tunnel not ready"}`);
            }
          } catch (e) {
            console.error(`[connectionProxy] WARP engine start failed: ${e?.message || e}`);
          }
        } else if (proxyPool.type === "tor") {
          try {
            const { ensureStarted, getActiveTorUrl, getStatus } = await import("@/lib/tor");
            if (await ensureStarted()) {
              effectiveProxyUrl = getActiveTorUrl();
            } else {
              console.error(`[connectionProxy] Tor engine not running: ${getStatus()?.lastError || "tunnel not ready"}`);
            }
          } catch (e) {
            console.error(`[connectionProxy] Tor engine start failed: ${e?.message || e}`);
          }
        }

        /**
         * Vercel/Cloudflare/Deno/Netlify relay proxies use base URL rewriting
         * instead of HTTP_PROXY environment variables.
         */
        if (proxyPool.type === "vercel" || proxyPool.type === "cloudflare" || proxyPool.type === "deno" || proxyPool.type === "netlify") {
          return {
            source: proxyPool.type,

            proxyPoolId,
            proxyPool,

            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: noProxy,

            strictProxy: proxyPool.strictProxy === true,

            vercelRelayUrl: proxyUrl, // Still mapped to vercelRelayUrl in the unified payload since they use the exact same header spec
          };
        }

        /**
         * Standard proxy pool (and WARP/Tor, which route through the engine's
         * live tunnel URL)
         */
        return {
          source: proxyPool.type === "warp" || proxyPool.type === "tor" ? proxyPool.type : "pool",

          proxyPoolId,
          proxyPool,

          connectionProxyEnabled: true,
          connectionProxyUrl: effectiveProxyUrl,
          connectionNoProxy: noProxy,

          strictProxy: proxyPool.strictProxy === true,
        };
      }
    }

    /**
     * -----------------------------
     * Legacy Proxy Fallback
     * -----------------------------
     */
    if (
      legacy.connectionProxyEnabled &&
      legacy.connectionProxyUrl
    ) {
      return {
        source: "legacy",

        proxyPoolId: proxyPoolId || null,
        proxyPool: null,

        strictProxy: poolStrictProxy,

        ...legacy,
      };
    }

    /**
     * -----------------------------
     * No Proxy Config
     * -----------------------------
     */
    return {
      source: "none",

      proxyPoolId: proxyPoolId || null,
      proxyPool: null,

      strictProxy: poolStrictProxy,

      ...legacy,
    };
  } catch (error) {
    console.error(
      "[resolveConnectionProxyConfig] Failed to resolve proxy config:",
      error
    );

    return {
      source: "error",

      proxyPoolId: null,
      proxyPool: null,

      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",

      strictProxy: false,
    };
  }
}

/**
 * Resolve the provider-level proxy config for stateless (keyless / no-auth)
 * provider traffic, where there is no per-connection proxy override.
 *
 * Preconditions: providerId is the resolved provider id (aliases already
 * applied by the caller); settings.providerStrategies[providerId] may carry a
 * pinned proxyPoolId and/or a rotateStrategy.
 * Postconditions: always resolves (never rejects) to a proxyAwareFetch-shaped
 * options object; a missing or invalid pool, or a settings/pool read failure,
 * degrades to the direct (disabled) config and logs the failure.
 * Side effects: advances the in-memory round-robin rotation state when
 * rotateStrategy is round-robin. getProxyPools is only touched when a
 * rotation strategy is active, so callers with no configured strategy do not
 * need pool access.
 *
 * Rotation re-picks among all active pools carrying a proxyUrl (not just the
 * pinned one): a pinned pool may have been deleted while the strategy stayed
 * set, and rotating through a stale pin would keep leaking the direct IP.
 */
export async function resolveProviderProxyOptions(providerId) {
  try {
    const settings = await getSettings();
    const override = (settings?.providerStrategies || {})[providerId] || {};
    const strategy = override.rotateStrategy || "none";
    let pickedId = override.proxyPoolId || null;

    if (strategy !== "none") {
      const allPools = await getProxyPools({ isActive: true });
      const poolIds = (allPools || []).filter((p) => p.proxyUrl).map((p) => p.id);
      pickedId = pickProxyPoolId(poolIds, strategy, providerId);
    }

    const resolved = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });

    return {
      source: resolved.source,
      proxyPoolId: resolved.proxyPoolId || null,
      connectionProxyEnabled: resolved.connectionProxyEnabled === true,
      connectionProxyUrl: resolved.connectionProxyUrl || "",
      connectionNoProxy: resolved.connectionNoProxy || "",
      vercelRelayUrl: resolved.vercelRelayUrl || "",
      strictProxy: resolved.strictProxy === true,
    };
  } catch (error) {
    console.error(
      "[resolveProviderProxyOptions] Failed to resolve provider proxy config:",
      error
    );
    return {
      source: "none",
      proxyPoolId: null,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",
      vercelRelayUrl: "",
      strictProxy: false,
    };
  }
}
