import { NextResponse } from "next/server";
import { getRequestHealth } from "@/lib/usageDb";
import { getProviderNodes } from "@/lib/localDb";
import { AI_PROVIDERS, getProviderByAlias } from "@/shared/constants/providers";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

async function buildProviderNameResolver() {
  const nodeMap = {};
  try {
    const nodes = await getProviderNodes();
    for (const node of nodes || []) {
      if (node?.id && node?.name) nodeMap[node.id] = node.name;
    }
  } catch {
    // Custom provider names are cosmetic; fall back to ids when the table is unavailable.
  }
  return (providerId) => {
    if (!providerId) return "unknown";
    return nodeMap[providerId] || getProviderByAlias(providerId)?.name || AI_PROVIDERS[providerId]?.name || providerId;
  };
}

/**
 * GET /api/usage/health
 * Query parameters: period (today|24h|7d|30d|60d|all), provider, model
 * Returns aggregated provider/model success rates, failure classes, and the
 * retained request-details window so the dashboard can state its coverage.
 */
export async function GET(request) {
  try {
    const { period, error } = parseUsageQuery(request);
    if (error) return NextResponse.json({ error }, { status: 400 });

    const params = new URL(request.url).searchParams;
    const provider = params.get("provider") || null;
    const model = params.get("model") || null;

    const health = await getRequestHealth({ period, provider, model });
    const resolveName = await buildProviderNameResolver();

    return NextResponse.json({
      ...health,
      providers: health.providers.map((entry) => ({
        ...entry,
        providerName: resolveName(entry.provider),
      })),
      models: health.models.map((entry) => ({
        ...entry,
        providerName: resolveName(entry.provider),
      })),
    });
  } catch (err) {
    console.error("[API] Failed to get request health:", err);
    return NextResponse.json({ error: "Failed to fetch request health" }, { status: 500 });
  }
}
