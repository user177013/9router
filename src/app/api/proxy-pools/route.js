import { NextResponse } from "next/server";
import { createProxyPool, getProviderConnections, getProviderNodes, getProxyPools } from "@/models";
import { AI_PROVIDERS, getProviderByAlias } from "@/shared/constants/providers";

function toBoolean(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

const VALID_PROXY_TYPES = ["http", "vercel", "cloudflare", "deno", "netlify", "warp", "tor"];

function normalizeProxyPoolInput(body = {}) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const proxyUrl = typeof body?.proxyUrl === "string" ? body.proxyUrl.trim() : "";
  const noProxy = typeof body?.noProxy === "string" ? body.noProxy.trim() : "";
  const isActive = body?.isActive === undefined ? true : body.isActive === true;
  const strictProxy = body?.strictProxy === true;
  const type = VALID_PROXY_TYPES.includes(body?.type) ? body.type : "http";
  const autoHop = body?.autoHop !== false;
  const enrollOneToOne = body?.enrollOneToOne !== false;
  const maxHopsRaw = Number(body?.maxHops);
  const maxHops = maxHopsRaw > 0 ? Math.floor(maxHopsRaw) : 3;

  if (!name) {
    return { error: "Name is required" };
  }

  if (!proxyUrl) {
    return { error: "Proxy URL is required" };
  }

  return { name, proxyUrl, noProxy, isActive, strictProxy, type, autoHop, enrollOneToOne, maxHops };
}

// Groups bound connections by pool: total count plus the distinct provider ids
// behind them. Provider-level grouping keeps the pool tooltip readable when
// many accounts of the same provider share one pool.
function buildUsageMap(connections = []) {
  const usageMap = new Map();

  for (const connection of connections) {
    const proxyPoolId = connection?.providerSpecificData?.proxyPoolId;
    if (!proxyPoolId) continue;

    let entry = usageMap.get(proxyPoolId);
    if (!entry) {
      entry = { count: 0, providers: new Set() };
      usageMap.set(proxyPoolId, entry);
    }
    entry.count += 1;
    entry.providers.add(connection?.provider || "unknown");
  }

  return usageMap;
}

async function buildProviderNameMap() {
  const nameMap = new Map();
  try {
    const nodes = await getProviderNodes();
    for (const node of nodes || []) {
      if (node?.id && node?.name) nameMap.set(node.id, node.name);
    }
  } catch {
    // Custom provider names are cosmetic; fall back to provider ids.
  }
  return nameMap;
}

// Mirrors the /api/usage/health resolver: custom node name first, then the
// built-in provider catalog, then the raw id.
function resolveProviderName(providerId, nodeNameMap) {
  if (!providerId) return "unknown";
  return nodeNameMap.get(providerId) || getProviderByAlias(providerId)?.name || AI_PROVIDERS[providerId]?.name || providerId;
}

// GET /api/proxy-pools - List proxy pools
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const isActive = toBoolean(searchParams.get("isActive"));
    const includeUsage = searchParams.get("includeUsage") === "true";

    const filter = {};
    if (isActive !== undefined) {
      filter.isActive = isActive;
    }

    const proxyPools = await getProxyPools(filter);

    if (!includeUsage) {
      return NextResponse.json({ proxyPools });
    }

    const connections = await getProviderConnections();
    const usageMap = buildUsageMap(connections);
    const nodeNameMap = await buildProviderNameMap();

    const enrichedProxyPools = proxyPools.map((pool) => {
      const usage = usageMap.get(pool.id);
      const boundProviders = usage
        ? [...usage.providers]
            .map((id) => ({ id, name: resolveProviderName(id, nodeNameMap) }))
            .sort((a, b) => a.name.localeCompare(b.name))
        : [];
      return {
        ...pool,
        boundConnectionCount: usage?.count || 0,
        boundProviders,
      };
    });

    return NextResponse.json({ proxyPools: enrichedProxyPools });
  } catch (error) {
    console.log("Error fetching proxy pools:", error);
    return NextResponse.json({ error: "Failed to fetch proxy pools" }, { status: 500 });
  }
}

// POST /api/proxy-pools - Create proxy pool
export async function POST(request) {
  try {
    const body = await request.json();
    const normalized = normalizeProxyPoolInput(body);

    if (normalized.error) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    const proxyPool = await createProxyPool(normalized);
    return NextResponse.json({ proxyPool }, { status: 201 });
  } catch (error) {
    console.log("Error creating proxy pool:", error);
    return NextResponse.json({ error: "Failed to create proxy pool" }, { status: 500 });
  }
}
