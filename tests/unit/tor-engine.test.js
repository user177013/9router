// Unit tests for the Tor engine's pure and mocked surfaces. No real tor binary
// is spawned: process-level behaviors are exercised through a fake control
// socket and mocked pool lookups.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTorDiagnosticRecord,
  isTorTransportError,
} from "../../src/lib/tor/diagnostics.js";
import { isOkReply, parseBootstrapProgress } from "../../src/lib/tor/control.js";
import {
  TOR_VERSION,
  parseTorChecksums,
  torBundleAssetName,
  torPlatformTarget,
  extractTorBundle,
} from "../../src/lib/tor/install.js";

const originalDataDir = process.env.DATA_DIR;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-tor-"));
  process.env.DATA_DIR = tempDir;
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("Tor diagnostics", () => {
  it("tags records with a dashboard-filterable tor category", () => {
    const record = createTorDiagnosticRecord("READINESS", "ECONNREFUSED", { port: 42912 });
    expect(record).toMatchObject({
      provider: "tor",
      model: "READINESS",
      status: "error",
      request: { category: "tor", event: "READINESS", port: 42912 },
      response: { error: "ECONNREFUSED" },
    });
  });

  it("classifies transport failures but not upstream HTTP errors", () => {
    expect(isTorTransportError({ code: "ECONNREFUSED" })).toBe(true);
    expect(isTorTransportError("socket hang up")).toBe(true);
    expect(isTorTransportError({ code: "UND_ERR_SOCKET" })).toBe(true);
    expect(isTorTransportError("upstream returned 429")).toBe(false);
  });

  it("redacts secrets from captured stderr", () => {
    const record = createTorDiagnosticRecord("TOR_EXIT", "exited token=do-not-store", {
      stderr: "password=do-not-store\nfailed",
    });
    expect(record.response.error).toBe("exited token=[redacted]");
    expect(record.response.stderr).toBe("password=[redacted]\nfailed");
  });
});

describe("Tor control helpers", () => {
  it("recognizes 250 replies and parses bootstrap progress", () => {
    expect(isOkReply(["250 OK"])).toBe(true);
    expect(isOkReply(["551 Oops"])).toBe(false);
    expect(isOkReply([])).toBe(false);
    expect(parseBootstrapProgress(["250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=73"])).toBe(73);
    expect(parseBootstrapProgress(["250 OK"])).toBeNull();
  });
});

describe("Tor installer helpers", () => {
  it("maps platforms to Expert Bundle naming and rejects unsupported ones", () => {
    expect(torPlatformTarget("win32", "x64")).toEqual({ os: "windows", arch: "x86_64" });
    expect(torPlatformTarget("darwin", "arm64")).toEqual({ os: "macos", arch: "aarch64" });
    expect(torPlatformTarget("linux", "x64")).toEqual({ os: "linux", arch: "x86_64" });
    expect(() => torPlatformTarget("aix", "x64")).toThrow(/unsupported/i);
    expect(torBundleAssetName({ os: "linux", arch: "x86_64" })).toBe(
      `tor-expert-bundle-linux-x86_64-${TOR_VERSION}.tar.gz`
    );
  });

  it("parses escaped checksum filenames", () => {
    const checksums = parseTorChecksums(
      "a".repeat(64) + "  tor-expert-bundle-linux-x86\\_64-16.0.4.tar.gz\n" +
      "b".repeat(64) + "  tor-expert-bundle-macos-arm64-16.0.4.tar.gz\n"
    );
    expect(checksums.get("tor-expert-bundle-linux-x86_64-16.0.4.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("tor-expert-bundle-macos-arm64-16.0.4.tar.gz")).toBe("b".repeat(64));
  });

  it("extracts tor/ and data/ while skipping debug/, docs/, pluggable transports, and traversal", () => {
    const tar = buildTarGz([
      { name: "tor/tor", body: Buffer.from("binary") },
      { name: "tor/libssl.so.3", body: Buffer.from("lib") },
      { name: "data/geoip", body: Buffer.from("geo") },
      { name: "debug/tor", body: Buffer.from("debug") },
      { name: "docs/tor.txt", body: Buffer.from("docs") },
      { name: "tor/pluggable_transports/lyrebird", body: Buffer.from("pt") },
      { name: "../escape.txt", body: Buffer.from("bad") },
    ]);
    const out = path.join(tempDir, "bundle");
    extractTorBundle(tar, out);
    expect(fs.existsSync(path.join(out, "tor", "tor"))).toBe(true);
    expect(fs.existsSync(path.join(out, "tor", "libssl.so.3"))).toBe(true);
    expect(fs.existsSync(path.join(out, "data", "geoip"))).toBe(true);
    expect(fs.existsSync(path.join(out, "debug"))).toBe(false);
    expect(fs.existsSync(path.join(out, "docs"))).toBe(false);
    expect(fs.existsSync(path.join(out, "tor", "pluggable_transports"))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, "escape.txt"))).toBe(false);
  });
});

describe("Tor engine policy", () => {
  it("classifies limit responses for automatic circuit rotation", async () => {
    const tor = await import("../../src/lib/tor/index.js");
    expect(tor.isLimitLike(429, "")).toBe(true);
    expect(tor.isLimitLike(500, "you have used up your free usage limit")).toBe(true);
    expect(tor.isLimitLike(403, "FreeTierError")).toBe(false);
    expect(tor.isLimitLike(402, "billing")).toBe(false);
  });

  it("exposes the fixed tunnel port and url", async () => {
    const tor = await import("../../src/lib/tor/index.js");
    expect(tor.getActiveTorUrl()).toBe("http://127.0.0.1:42911");
    expect(tor.getActiveTorPort()).toBe(42911);
    expect(tor.getStatus()).toMatchObject({ running: false, controlPort: 42912, hops: 0 });
  });
});

describe("Tor torrc generation", () => {
  it("leaves the Log destination unquoted so tor can open the file", async () => {
    const { buildTorrcLines } = await import("../../src/lib/tor/index.js");
    const lines = buildTorrcLines({
      dataDirPath: "C:/data/tor/data",
      cookieFilePath: "C:/data/tor/control_auth_cookie",
      logFilePath: "C:/data/tor/tor.log",
      proxyPort: 42911,
      controlPort: 42912,
      binaryPath: path.join(tempDir, "bundle", "tor", "tor.exe"),
    });
    const logLine = lines.find((line) => line.startsWith("Log notice file "));
    expect(logLine).toBe("Log notice file C:/data/tor/tor.log");
    expect(lines.find((line) => line.startsWith("DataDirectory "))).toContain('"C:/data/tor/data"');
  });
});

describe("Tor control socket session", () => {
  it("authenticates with the cookie and sends SIGNAL NEWNYM", async () => {
    const cookie = Buffer.from("secret-cookie");
    const cookiePath = path.join(tempDir, "control_auth_cookie");
    fs.writeFileSync(cookiePath, cookie);

    const received = [];
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          received.push(line);
          if (line.startsWith("AUTHENTICATE")) socket.write("250 OK\r\n");
          else if (line === "SIGNAL NEWNYM") socket.write("250 OK\r\n");
          else socket.write("551 unknown\r\n");
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    const { torControlSession } = await import("../../src/lib/tor/control.js");
    const replies = await torControlSession({
      port,
      cookiePath,
      commands: ["SIGNAL NEWNYM"],
    });
    expect(replies).toEqual([["250 OK"]]);
    expect(received[0]).toBe(`AUTHENTICATE ${cookie.toString("hex")}`);
    expect(received[1]).toBe("SIGNAL NEWNYM");
    await new Promise((resolve) => server.close(resolve));
  });

  it("rejects when the control command returns a non-250 reply", async () => {
    const cookiePath = path.join(tempDir, "control_auth_cookie");
    fs.writeFileSync(cookiePath, Buffer.from("secret-cookie"));
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          socket.write(line.startsWith("AUTHENTICATE") ? "250 OK\r\n" : "551 nope\r\n");
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const { torControlSession } = await import("../../src/lib/tor/control.js");
    await expect(
      torControlSession({ port, cookiePath, commands: ["SIGNAL NEWNYM"] })
    ).rejects.toThrow(/command failed/i);
    await new Promise((resolve) => server.close(resolve));
  });
});

// Minimal ustar builder for the install extraction test.
function buildTarGz(entries) {
  const blocks = [];
  for (const { name, body } of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    blocks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}
