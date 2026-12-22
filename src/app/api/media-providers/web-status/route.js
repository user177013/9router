import { NextResponse } from "next/server";
import { AI_PROVIDERS, getProvidersByKind, resolveProviderId } from "@/shared/constants/providers";
import { probeSearchProvider } from "open-sse/handlers/search/health.js";

export const dynamic = "force-dynamic";

// Short cache so repeated dashboard loads don't re-probe every no-auth provider
// on each render, while still surfacing a dead endpoint quickly.
const CACHE_TTL_MS = 15000;
const cache = (global.__webSearchStatusCache ??= new Map());

async function statusFor(provider, { force = false } = {}) {
  const cached = cache.get(provider.id);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  const value = { provider: provider.id, ...(await probeSearchProvider({ providerId: provider.id, providerConfig: provider.searchConfig })) };
  cache.set(provider.id, { at: Date.now(), value });
  return value;
}

async function buildResponse(request, { force = false } = {}) {
  const providerParam = new URL(request.url).searchParams.get("provider");
  let providers;
  if (providerParam) {
    const id = resolveProviderId(providerParam);
    const provider = AI_PROVIDERS[id];
    if (!provider) return NextResponse.json({ error: "Unknown provider" }, { status: 404 });
    // No-auth providers without an external endpoint (in-process TTS, free
    // LLM lanes) have nothing to probe; report no status instead of failing.
    providers = provider.noAuth && provider.searchConfig ? [provider] : [];
  } else {
    providers = getProvidersByKind("webSearch").filter((p) => p.noAuth && p.searchConfig);
  }

  const entries = await Promise.all(
    providers.map(async (provider) => [provider.id, await statusFor(provider, { force })])
  );
  return NextResponse.json({ statuses: Object.fromEntries(entries) });
}

/**
 * GET /api/media-providers/web-status[?provider=id]
 *
 * Probes the deployment-configured endpoint of no-auth web-search providers
 * (SearXNG) so the dashboard can show real reachability instead of always
 * claiming "Ready". Returns { statuses: { [providerId]: probeResult } }.
 * Providers without a probed endpoint are omitted from `statuses`.
 */
export async function GET(request) {
  try {
    return await buildResponse(request);
  } catch (error) {
    return NextResponse.json({ error: error.message || "Status probe failed" }, { status: 500 });
  }
}

// Re-check without the short cache (used by the dashboard's "Recheck" button).
export async function POST(request) {
  try {
    return await buildResponse(request, { force: true });
  } catch (error) {
    return NextResponse.json({ error: error.message || "Status probe failed" }, { status: 500 });
  }
}
