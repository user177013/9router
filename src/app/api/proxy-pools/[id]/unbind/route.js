import { NextResponse } from "next/server";
import {
  getProxyPoolById,
  unbindProxyPoolFromConnections,
} from "@/models";
import { getSettings, updateSettings } from "@/lib/localDb";

// Provider-level pins live in settings.providerStrategies[providerId].proxyPoolId
// and back keyless/no-auth traffic (NoAuthProxyCard). Removes only the matching
// pin while preserving sibling keys such as fallbackStrategy/rotateStrategy.
async function clearProviderStrategyBindings(poolId) {
  const settings = await getSettings();
  const current = settings?.providerStrategies || {};
  const next = {};
  let cleared = 0;

  for (const [providerId, override] of Object.entries(current)) {
    if (!override || typeof override !== "object" || override.proxyPoolId !== poolId) {
      next[providerId] = override;
      continue;
    }
    cleared += 1;
    const rest = { ...override };
    delete rest.proxyPoolId;
    if (Object.keys(rest).length > 0) next[providerId] = rest;
  }

  if (cleared > 0) await updateSettings({ providerStrategies: next });
  return cleared;
}

// POST /api/proxy-pools/[id]/unbind - Remove every binding that points at this pool
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getProxyPoolById(id);

    if (!existing) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    const unboundConnections = await unbindProxyPoolFromConnections(id);
    const unboundProviders = await clearProviderStrategyBindings(id);

    return NextResponse.json({
      success: true,
      unboundConnections,
      unboundProviders,
      unboundTotal: unboundConnections + unboundProviders,
    });
  } catch (error) {
    console.log("Error unbinding proxy pool:", error);
    return NextResponse.json({ error: "Failed to unbind proxy pool" }, { status: 500 });
  }
}
