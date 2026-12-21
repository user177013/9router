import { describe, expect, it } from "vitest";
import {
  DISPOSABLE_KEY_TTL_MS,
  disposableKeyPayload,
} from "@/app/(dashboard)/dashboard/endpoint/components/disposableKey.js";
import { KEY_EXPIRY_PRESETS } from "@/shared/constants/apiKeys.js";

describe("disposable key payload", () => {
  it("expires exactly 24 hours after creation", () => {
    const now = new Date("2026-12-21T12:00:00.000Z");
    const payload = disposableKeyPayload(now);
    expect(DISPOSABLE_KEY_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(payload.expiresAt).toBe("2026-12-22T12:00:00.000Z");
  });

  it("names the key with a second-precision local timestamp", () => {
    const payload = disposableKeyPayload(new Date("2026-12-21T12:05:00.000Z"));
    expect(payload.name).toMatch(/^Disposable \w{3} \d{1,2}, \d{2}:\d{2}:\d{2}$/);
    expect(payload.name.length).toBeLessThanOrEqual(100);
  });

  it("offers a 24-hour option for standard keys alongside longer presets", () => {
    const preset = KEY_EXPIRY_PRESETS.find((p) => p.value === "24h");
    expect(preset).toEqual({ value: "24h", label: "24 hours", days: 1 });
    expect(KEY_EXPIRY_PRESETS.map((p) => p.value)).toContain("7d");
  });
});
