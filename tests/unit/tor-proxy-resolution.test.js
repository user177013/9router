// Regression test: a Tor proxy pool resolves through the Tor engine's live
// tunnel URL (the stored pool URL is only a marker), and reports source "tor".
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/models", () => ({
  getProxyPoolById: vi.fn(),
}));
vi.mock("@/lib/tor", () => ({
  ensureStarted: vi.fn(async () => true),
  getActiveTorUrl: vi.fn(() => "http://127.0.0.1:42911"),
  getStatus: vi.fn(() => ({ running: true, lastError: null })),
}));

const { getProxyPoolById } = await import("@/models");
const { ensureStarted, getActiveTorUrl } = await import("@/lib/tor");
const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Tor proxy pool resolution", () => {
  it("routes an active tor pool through the engine's live tunnel URL", async () => {
    getProxyPoolById.mockResolvedValue({
      id: "tor-1",
      type: "tor",
      isActive: true,
      // Deliberately a marker URL that differs from the live engine URL.
      proxyUrl: "http://127.0.0.1:42911",
      strictProxy: true,
    });
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: "tor-1" });
    expect(ensureStarted).toHaveBeenCalled();
    expect(getActiveTorUrl).toHaveBeenCalled();
    expect(cfg).toMatchObject({
      source: "tor",
      proxyPoolId: "tor-1",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:42911",
      strictProxy: true,
    });
  });

  it("keeps strictProxy when the tor pool is inactive but still strict", async () => {
    getProxyPoolById.mockResolvedValue({
      id: "tor-2",
      type: "tor",
      isActive: false,
      proxyUrl: "http://127.0.0.1:42911",
      strictProxy: true,
    });
    const cfg = await resolveConnectionProxyConfig({ proxyPoolId: "tor-2" });
    expect(cfg).toMatchObject({ source: "none", strictProxy: true });
  });
});
