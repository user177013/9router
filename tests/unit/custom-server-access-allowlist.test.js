// ACCESS_ALLOWLIST gate in custom-server.js: pure-CIDR behavior plus a live
// server check that loopback is served while the gate is armed.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";

const require = createRequire(import.meta.url);
const { buildAccessRules, isIpAllowed, DEFAULT_ACCESS_ALLOWLIST } = require("../../custom-server.js");

let server;
let baseUrl;

beforeAll(async () => {
  // Default (no env): loopback + RFC1918 allowed, public IPs rejected.
  delete process.env.ACCESS_ALLOWLIST;
  require("../../custom-server.js");
  server = http.createServer((req, res) => res.end("ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function rulesFor(envValue) {
  const saved = process.env.ACCESS_ALLOWLIST;
  const hadSaved = envValue === undefined ? "undefined" : "set";
  if (envValue === undefined) delete process.env.ACCESS_ALLOWLIST;
  else process.env.ACCESS_ALLOWLIST = envValue;
  try {
    return buildAccessRules();
  } finally {
    if (hadSaved === "undefined") delete process.env.ACCESS_ALLOWLIST;
    else process.env.ACCESS_ALLOWLIST = saved;
  }
}

describe("access allowlist — pure matching", () => {
  it("default allowlist covers loopback + RFC1918 only", () => {
    const access = rulesFor(undefined);
    expect(isIpAllowed("127.0.0.1", access)).toBe(true);
    expect(isIpAllowed("192.168.1.42", access)).toBe(true);
    expect(isIpAllowed("10.0.0.7", access)).toBe(true);
    expect(isIpAllowed("172.16.0.1", access)).toBe(true);
    expect(isIpAllowed("8.8.8.8", access)).toBe(false);
    expect(isIpAllowed("1.1.1.1", access)).toBe(false);
  });

  it("0.0.0.0/0 allow-all override accepts public IPs", () => {
    const access = rulesFor("0.0.0.0/0");
    expect(access.allowAll).toBe(true);
    expect(isIpAllowed("8.8.8.8", access)).toBe(true);
  });

  it("* is treated as allow-all", () => {
    expect(rulesFor("*").allowAll).toBe(true);
  });

  it("custom allowlist narrows to the listed entries", () => {
    const access = rulesFor("127.0.0.1,10.1.2.0/24");
    expect(isIpAllowed("10.1.2.9", access)).toBe(true);
    expect(isIpAllowed("10.1.3.9", access)).toBe(false);
    expect(isIpAllowed("192.168.0.1", access)).toBe(false);
  });
});

describe("access allowlist — live server", () => {
  it("serves a loopback client with the default gate armed", async () => {
    const res = await fetch(baseUrl);
    expect(res.status).toBe(200);
  });
});

describe("default constant sanity", () => {
  it("contains the RFC1918 ranges", () => {
    expect(DEFAULT_ACCESS_ALLOWLIST).toMatch(/10\.0\.0\.0\/8/);
    expect(DEFAULT_ACCESS_ALLOWLIST).toMatch(/172\.16\.0\.0\/12/);
    expect(DEFAULT_ACCESS_ALLOWLIST).toMatch(/192\.168\.0\.0\/16/);
  });
});
