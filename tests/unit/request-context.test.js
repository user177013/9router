// The routing/diagnostic `context` attached to a request detail: the fields
// that explain a 429 → 200 flip (egress IP + identity seq, attempt chain,
// route proof, provider identity). These live outside observabilityMaxJsonSize
// truncation, so their shape is small and stable.
import { describe, it, expect } from "vitest";
import {
  newRequestId,
  egressBlock,
  sanitizeProxyUrl,
  pruneEmpty,
  createRequestContext,
  attemptContext,
  attachIdentity,
  attachRoute,
  getResponseRoute,
  ROUTE_FIELD,
} from "../../open-sse/utils/requestContext.js";

describe("egressBlock", () => {
  it("buckets IPv6 by /64 across compressed and uncompressed spellings", () => {
    expect(egressBlock("2a09:bac1:3480:628::3c2:28")).toBe("2a09:bac1:3480:628");
    expect(egressBlock("2a09:bac1:3480:0628:0000:0000:03c2:0028")).toBe("2a09:bac1:3480:628");
    // Trailing "::" expands the missing hextets rather than dropping them.
    expect(egressBlock("2001:db8:85a3::")).toBe("2001:db8:85a3:0");
    // A different suffix inside the same /64 is the same quota bucket.
    expect(egressBlock("2a09:bac1:3480:628::ffff:1")).toBe(egressBlock("2a09:bac1:3480:628::1"));
    // A different /64 is not.
    expect(egressBlock("2a09:bac1:3480:629::1")).not.toBe(egressBlock("2a09:bac1:3480:628::1"));
  });

  it("buckets IPv4 by /24", () => {
    expect(egressBlock("203.0.113.42")).toBe("203.0.113");
    expect(egressBlock("203.0.113.99")).toBe(egressBlock("203.0.113.42"));
    expect(egressBlock("203.0.114.1")).not.toBe(egressBlock("203.0.113.42"));
  });

  it("returns null for falsy input", () => {
    expect(egressBlock(null)).toBeNull();
    expect(egressBlock("")).toBeNull();
  });
});

describe("sanitizeProxyUrl", () => {
  it("strips credentials and keeps scheme://host:port", () => {
    expect(sanitizeProxyUrl("socks5://user:p%40ss@127.0.0.1:9050")).toBe("socks5://127.0.0.1:9050");
    expect(sanitizeProxyUrl("http://127.0.0.1:42901")).toBe("http://127.0.0.1:42901");
  });

  it("returns an empty string for unparseable or empty input", () => {
    expect(sanitizeProxyUrl("")).toBe("");
    expect(sanitizeProxyUrl("not a url")).toBe("");
    expect(sanitizeProxyUrl(null)).toBe("");
  });
});

describe("createRequestContext", () => {
  it("drops empty sub-objects and absent scalars", () => {
    const ctx = createRequestContext({ requestId: "req_1", attempt: 1, route: null, egress: {} });
    expect(ctx).toEqual({ requestId: "req_1", attempt: 1 });
  });

  it("returns null when nothing carried information", () => {
    expect(createRequestContext({})).toBeNull();
    expect(createRequestContext()).toBeNull();
  });

  it("keeps a populated egress snapshot and inbound block", () => {
    const ctx = createRequestContext({
      requestId: "req_2",
      attempt: 2,
      hops: { warp: 1, tor: 0 },
      inbound: { endpoint: "/v1/chat/completions", ip: "127.0.0.1" },
      egress: { type: "warp", port: 42902, identitySeq: 4, ip: "2a09:bac5::1", block: "2a09:bac5:0:0" },
    });
    expect(ctx.egress).toMatchObject({ type: "warp", port: 42902, identitySeq: 4 });
    expect(ctx.hops).toEqual({ warp: 1, tor: 0 });
    expect(ctx.inbound.ip).toBe("127.0.0.1");
  });
});

describe("attemptContext", () => {
  it("carries the shared requestId and this attempt's hop counters", () => {
    const ctx = attemptContext({ requestId: "req_x" }, { attempt: 3, warpHops: 2, torHops: 0 });
    expect(ctx).toMatchObject({ requestId: "req_x", attempt: 3, hops: { warp: 2, tor: 0 } });
  });

  it("attaches egress and route only when supplied", () => {
    const bare = attemptContext({ requestId: "req_y" }, { attempt: 1 });
    expect(bare.egress).toBeUndefined();
    expect(bare.route).toBeUndefined();
    const full = attemptContext({ requestId: "req_y" }, {
      attempt: 2,
      egress: { type: "warp" },
      route: { proxyPoolId: "pool-1" },
    });
    expect(full.egress).toEqual({ type: "warp" });
    expect(full.route).toEqual({ proxyPoolId: "pool-1" });
  });

  it("works with a null base (caller with no request context)", () => {
    expect(attemptContext(null, { attempt: 1 })).toMatchObject({ attempt: 1 });
  });
});

describe("attachIdentity", () => {
  it("merges into the existing identity without clobbering earlier fields", () => {
    const ctx = { identity: { session: "ses_a" } };
    attachIdentity(ctx, { envDir: "/home/u/opencode-projects/project-abc", envGeneration: 2 });
    expect(ctx.identity).toEqual({ session: "ses_a", envDir: "/home/u/opencode-projects/project-abc", envGeneration: 2 });
  });

  it("is a no-op for an empty identity", () => {
    const ctx = { requestId: "req_z" };
    expect(attachIdentity(ctx, null)).toBe(ctx);
    expect(ctx.identity).toBeUndefined();
  });

  it("creates a context when none exists yet", () => {
    expect(attachIdentity(null, { session: "ses_b" })).toEqual({ identity: { session: "ses_b" } });
  });
});

describe("route marker", () => {
  it("round-trips a descriptor without polluting JSON or equality", () => {
    const response = new Response("ok", { status: 200 });
    const descriptor = { transport: "adapter", proxyUrl: "http://127.0.0.1:42901", verified: true };
    expect(attachRoute(response, descriptor)).toBe(response);
    expect(getResponseRoute(response)).toEqual(descriptor);
    // Non-enumerable marker: invisible to serialization and key enumeration.
    expect(Object.keys(response)).not.toContain(ROUTE_FIELD);
  });

  it("returns null for a response that never went through the transport layer", () => {
    expect(getResponseRoute(new Response("x"))).toBeNull();
    expect(getResponseRoute(null)).toBeNull();
  });

  it("never throws on a frozen object", () => {
    const frozen = Object.freeze({ ok: true });
    expect(attachRoute(frozen, { transport: "direct" })).toBe(frozen);
    expect(getResponseRoute(frozen)).toBeNull();
  });
});

describe("newRequestId", () => {
  it("mints distinct ids in the expected shape", () => {
    const a = newRequestId();
    const b = newRequestId();
    expect(a).toMatch(/^req_[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
  });
});
