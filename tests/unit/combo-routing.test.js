import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { getRotatedModels, resetComboRotation, handleComboChat } from "../../open-sse/services/combo.js";

describe("combo round-robin routing", () => {
  beforeEach(() => {
    resetComboRotation();
  });

  it("keeps existing one-request round-robin behavior by default", () => {
    const models = ["provider/model-a", "provider/model-b"];

    const firstChoices = Array.from({ length: 4 }, () => (
      getRotatedModels(models, "code-xhigh", "round-robin")[0]
    ));

    expect(firstChoices).toEqual([
      "provider/model-a",
      "provider/model-b",
      "provider/model-a",
      "provider/model-b",
    ]);
  });

  it("sticks to each combo model for the configured number of requests", () => {
    const models = ["provider/model-a", "provider/model-b"];

    const firstChoices = Array.from({ length: 6 }, () => (
      getRotatedModels(models, "code-xhigh", "round-robin", 2)[0]
    ));

    expect(firstChoices).toEqual([
      "provider/model-a",
      "provider/model-a",
      "provider/model-b",
      "provider/model-b",
      "provider/model-a",
      "provider/model-a",
    ]);
  });

  it("tracks sticky rotation independently per combo", () => {
    const models = ["provider/model-a", "provider/model-b"];

    expect(getRotatedModels(models, "code-high", "round-robin", 2)[0]).toBe("provider/model-a");
    expect(getRotatedModels(models, "code-xhigh", "round-robin", 2)[0]).toBe("provider/model-a");
    expect(getRotatedModels(models, "code-high", "round-robin", 2)[0]).toBe("provider/model-a");
    expect(getRotatedModels(models, "code-high", "round-robin", 2)[0]).toBe("provider/model-b");
    expect(getRotatedModels(models, "code-xhigh", "round-robin", 2)[0]).toBe("provider/model-a");
  });

  it("does not rotate fallback combos", () => {
    const models = ["provider/model-a", "provider/model-b"];

    expect(getRotatedModels(models, "code-xhigh", "fallback", 2)).toEqual(models);
    expect(getRotatedModels(models, "code-xhigh", "fallback", 2)).toEqual(models);
  });
});

describe("combo random routing", () => {
  beforeEach(() => {
    resetComboRotation();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns a permutation of the input (same members, no duplicates/omissions)", () => {
    const models = ["a", "b", "c", "d", "e"];
    const result = getRotatedModels(models, "test", "random", 1, () => 0.5);
    expect([...result].sort()).toEqual([...models].sort());
    expect(result).toHaveLength(models.length);
  });

  it("does not mutate the input array", () => {
    const models = ["a", "b", "c"];
    getRotatedModels(models, "test", "random", 1, () => 0.99);
    expect(models).toEqual(["a", "b", "c"]);
  });

  it("with () => 0.999 the order stays [a, b, c]", () => {
    const models = ["a", "b", "c"];
    const result = getRotatedModels(models, "test", "random", 1, () => 0.999);
    // Fisher-Yates: i=2: j=floor(0.999*3)=2 → swap(2,2) no-op
    //               i=1: j=floor(0.999*2)=1 → swap(1,1) no-op
    expect(result).toEqual(["a", "b", "c"]);
  });

  it("with () => 0 the order becomes [b, c, a] (Fisher-Yates reversal)", () => {
    const models = ["a", "b", "c"];
    const result = getRotatedModels(models, "test", "random", 1, () => 0);
    // i=2: j=floor(0*3)=0 → swap(2,0): [c, b, a]
    // i=1: j=floor(0*2)=0 → swap(1,0): [b, c, a]
    expect(result).toEqual(["b", "c", "a"]);
  });

  it("is stateless: two calls with the same stub produce the same result", () => {
    const models = ["a", "b", "c", "d"];
    const stub = () => 0.3;
    const first = getRotatedModels(models, "test", "random", 1, stub);
    const second = getRotatedModels(models, "test", "random", 1, stub);
    expect(first).toEqual(second);
  });

  it("ignores stickyLimit for random strategy", () => {
    const models = ["a", "b", "c"];
    const r1 = getRotatedModels(models, "test", "random", 5, () => 0);
    const r2 = getRotatedModels(models, "test", "random", 5, () => 0);
    expect(r1).toEqual(r2);
  });

  it("handleComboChat with random strategy stops at first success", async () => {
    const models = ["p/a", "p/b", "p/c"];
    const spy = vi.spyOn(Math, "random");

    // Fisher-Yates with random()=0.5 on [p/a, p/b, p/c]:
    // i=2: j=floor(0.5*3)=1 → swap(2,1) → [p/a, p/c, p/b]
    // i=1: j=floor(0.5*2)=1 → swap(1,1) no-op → [p/a, p/c, p/b]
    spy.mockImplementation(() => 0.5);

    const calledModels = [];
    const handleSingleModel = vi.fn(async (_body, modelStr) => {
      calledModels.push(modelStr);
      if (modelStr === "p/c") {
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Service Unavailable", { status: 503 });
    });

    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const result = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models,
      handleSingleModel,
      log,
      comboName: "random-test",
      comboStrategy: "random",
    });

    expect(result.status).toBe(200);
    // "p/a" fails (503), "p/c" succeeds → stop after 2 calls
    expect(calledModels).toEqual(["p/a", "p/c"]);
  });

  it("handleComboChat with random strategy tries every member exactly once when all fail", async () => {
    const models = ["p/a", "p/b", "p/c"];
    const spy = vi.spyOn(Math, "random");
    spy.mockImplementation(() => 0);
    // Fisher-Yates with () => 0 for [p/a, p/b, p/c]:
    // i=2: j=0 → [p/c, p/b, p/a]
    // i=1: j=0 → [p/b, p/c, p/a]

    const calledModels = [];
    const handleSingleModel = vi.fn(async (_body, modelStr) => {
      calledModels.push(modelStr);
      return new Response("Service Unavailable", { status: 503 });
    });

    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const result = await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models,
      handleSingleModel,
      log,
      comboName: "random-test",
      comboStrategy: "random",
    });

    expect(result.status).toBe(503);
    // All 3 members tried in shuffled order, no repeats
    expect(calledModels).toEqual(["p/b", "p/c", "p/a"]);
    expect(handleSingleModel).toHaveBeenCalledTimes(3);
  });
});
