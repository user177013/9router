import { getModelAliases, getCustomModels } from "@/models";
import { getProviderConnections } from "@/lib/localDb";
import { loadLiveRouteModels } from "@/lib/modelCatalog/liveRoutes.js";
import { resolveCatalogThinkingLevels } from "open-sse/services/providerModelCatalog.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { AI_MODELS } from "@/shared/constants/models";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { createDisabledModelCheck } from "@/shared/utils/disabledModels";
import openCode from "open-sse/providers/registry/opencode.js";
import { openCodeFreeLimits } from "@/app/api/providers/suggested-models/filters.js";

// Build the model list with aliases, capability caps, and thinking levels.
//
// Shared by GET /api/models (which ships the whole list) and POST
// /api/models/caps (which resolves a handful of ids for the combos page).
// Keeping one builder guarantees the two cannot drift: caps are computed with
// the PROVIDER_MODELS storage key (`m.provider`), NOT the resolved provider id,
// so re-deriving it elsewhere silently disagrees for the ~30 providers whose
// alias differs from their id (kr->kiro, cbcn->codebuddy-cn, gh->github, ...).
//
// Live routes are consulted so that when a provider connection overrides the
// synced models.dev catalog, both the capabilities and thinking levels
// reflect the live source of truth.
export async function buildModelList() {
  const modelAliases = await getModelAliases();
  const disabled = await getDisabledModels();
  const isDisabled = createDisabledModelCheck(disabled);
  const customRows = await getCustomModels();

  const routes = [
    ...AI_MODELS.map((m) => `${getProviderAlias(m.provider) || m.provider}/${m.model}`),
    ...customRows.map((m) => `${m.providerAlias}/${m.id}`),
  ];
  const liveModel = await loadLiveRouteModels(await getProviderConnections(), routes);

  const models = AI_MODELS
    .filter((m) => {
      const alias = getProviderAlias(m.provider) || m.provider;
      return !isDisabled(m.provider, alias, m.model);
    })
    .map((m) => {
      const fullModel = `${m.provider}/${m.model}`;
      const providerAlias = getProviderAlias(m.provider) || m.provider;
      const routedModel = `${providerAlias}/${m.model}`;
      const live = liveModel(routedModel);
      const providerId = ALIAS_TO_ID[m.provider] || m.provider;
      const c = {
        ...(live?.capabilities ?? getCapabilitiesForModel(m.provider, m.model)),
        ...(providerId === openCode.id ? openCodeFreeLimits(m.model, live?.metadata) : {}),
      };
      const thinkingLevels = resolveCatalogThinkingLevels(m.provider, m.model, c, live?.metadata);
      return {
        ...m,
        fullModel,
        routedModel,
        alias: modelAliases[fullModel] || m.model,
        // Same per-model set /v1/models already publishes, so CLI-tool cards can
        // seed thinking levels instead of guessing them (Pi, opencode).
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: c,
      };
    });

  // Custom models ride along; their stored caps override the name heuristic.
  // A custom row whose provider alias routes to an already-listed model is a
  // pure shadow: the real entry wins (and is listed first), but this row would
  // land later with the same routedModel key and the client's last-write-wins
  // map then serves its thinner caps (a pre-registry "add custom model" row
  // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
  // resolve the survivors' provider id, not the UI alias: the capability
  // tables are keyed by provider id, and an alias like `ocg` misses the
  // provider-scoped entries and falls back to the generic patterns.
  const seenFull = new Set(models.map((m) => m.fullModel));
  const seenRouted = new Set(models.map((m) => m.routedModel));
  const customModels = customRows.filter((m) => {
    if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
    const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
    if (isDisabled(providerId, getProviderAlias(providerId), m.id)) return false;
    if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
    return !seenFull.has(`${m.providerAlias}/${m.id}`);
  });
  for (const m of customModels) {
    const fullModel = `${m.providerAlias}/${m.id}`;
    const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
    const live = liveModel(fullModel);
    const c = {
      ...getCapabilitiesForModel(providerId, m.id),
      ...m.caps,
      ...live?.metadata.capabilities,
      ...(providerId === openCode.id ? openCodeFreeLimits(m.id, live?.metadata) : {}),
    };
    const thinkingLevels = resolveCatalogThinkingLevels(providerId, m.id, c, live?.metadata);
    models.push({
      provider: m.providerAlias,
      model: m.id,
      name: m.name || m.id,
      fullModel,
      routedModel: fullModel,
      alias: modelAliases[fullModel] || m.id,
      ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
      caps: c,
    });
  }

  return models;
}
