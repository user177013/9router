import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { NETLIFY_RELAY_FUNCTION_CODE } from "../../src/lib/network/netlifyRelay.js";

// IP-identity headers that must never reach the upstream LLM provider.
// Each edge platform injects one of these (x-forwarded-for / x-real-ip /
// cf-connecting-ip ...); the relay is the only gateway to upstream, so
// stripping them there closes the leak.
const IP_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "x-client-ip",
  "x-remote-ip",
  "true-client-ip",
  "forwarded",
  "cf-connecting-ip",
  "x-vercel-forwarded-for",
];

function readRelaySource(rel) {
  const p = new URL(`../../src/app/api/proxy-pools/${rel}-deploy/route.js`, import.meta.url);
  return readFileSync(fileURLToPath(p), "utf8");
}

// Runs the bundled Netlify relay handler with a capturing fetch.
function runNetlifyRelay(fakeFetch, event) {
  const exports = {};
  new Function("exports", "fetch", "Buffer", NETLIFY_RELAY_FUNCTION_CODE)(exports, fakeFetch, Buffer);
  return exports.handler(event);
}

describe("relay IP-identity header stripping", () => {
  it("Netlify relay strips IP headers before forwarding upstream, keeps ordinary headers", async () => {
    let captured;
    const captureFetch = async (_url, init) => {
      captured = init.headers;
      return {
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        arrayBuffer: async () => new TextEncoder().encode("{}").buffer.slice(0),
      };
    };

    await runNetlifyRelay(captureFetch, {
      headers: {
        "x-relay-target": "https://api.example.com",
        "x-relay-path": "/v1/chat",
        "host": "relay-x.netlify.app",
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.42",
        "x-real-ip": "203.0.113.42",
        "x-client-ip": "203.0.113.42",
        "true-client-ip": "203.0.113.42",
        "cf-connecting-ip": "203.0.113.42",
      },
      httpMethod: "POST",
      body: "x",
    });

    const lowered = Object.fromEntries(
      Object.entries(captured).map(([k, v]) => [k.toLowerCase(), v])
    );
    for (const h of [...IP_HEADERS, "x-relay-target", "x-relay-path", "host"]) {
      expect(lowered[h], `${h} leaked upstream`).toBeUndefined();
    }
    expect(lowered["content-type"]).toBe("application/json");
  });

  it.each(["vercel", "cloudflare", "deno", "netlify"])(
    "%s deploy bundle blocks all known IP-identity headers",
    (rel) => {
      const src =
        rel === "netlify"
          ? readFileSync(fileURLToPath(new URL("../../src/lib/network/netlifyRelay.js", import.meta.url)), "utf8")
          : readRelaySource(rel);
      for (const h of IP_HEADERS) {
        expect(src, `${rel} relay missing block on ${h}`).toContain(h);
      }
    }
  );
});
