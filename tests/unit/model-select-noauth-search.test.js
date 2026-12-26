import { describe, expect, it } from "vitest";
import { buildModelGroups, collectModelValues } from "@/shared/utils/selectableModels.js";

describe("no-auth search providers in model selection (#3269)", () => {
  it("offers SearXNG as a Web Search combo member without a connection", () => {
    const groups = buildModelGroups({ kindFilter: "webSearch", connections: [] });

    expect(groups.searxng?.models).toEqual([
      { id: "searxng", name: "SearXNG", value: "searxng" },
    ]);
    expect(collectModelValues(groups)).toContain("searxng");
  });

  it("offers keyless providers without a connection but keeps credentialed ones gated", () => {
    const empty = buildModelGroups({ kindFilter: "webSearch", connections: [] });
    // Tavily's free keyless tier needs no stored credential, so it is offered
    // even with no connections; genuinely credentialed providers are not.
    expect(empty.tavily).toBeDefined();
    expect(empty.exa).toBeUndefined();

    const connected = buildModelGroups({
      kindFilter: "webSearch",
      connections: [{ provider: "tavily", isActive: true }],
    });
    expect(collectModelValues(connected)).toContain("tavily");
    expect(collectModelValues(connected)).toContain("searxng");
    // The keyless entry and the connection entry must not duplicate.
    expect(collectModelValues(connected).filter((value) => value === "tavily")).toEqual(["tavily"]);
  });

  it("respects an explicitly deactivated SearXNG connection", () => {
    const groups = buildModelGroups({
      kindFilter: "webSearch",
      connections: [],
      allConnections: [{ provider: "searxng", isActive: false }],
    });
    expect(groups.searxng).toBeUndefined();
  });

  it.each([null, "webFetch", "tts"])("does not offer SearXNG for kind %s", (kindFilter) => {
    const groups = buildModelGroups({ kindFilter, connections: [] });
    expect(groups.searxng).toBeUndefined();
  });

  it("does not duplicate SearXNG when a connection is also present", () => {
    const groups = buildModelGroups({
      kindFilter: "webSearch", connections: [{ provider: "searxng", isActive: true }],
    });
    expect(collectModelValues(groups).filter(value => value === "searxng")).toEqual(["searxng"]);
  });

  it("does not automatically offer hidden no-auth TTS providers", () => {
    const groups = buildModelGroups({ kindFilter: "tts", connections: [] });
    expect(groups.coqui).toBeUndefined();
    expect(groups.tortoise).toBeUndefined();
    expect(groups["edge-tts"]).toBeDefined();
  });
});
