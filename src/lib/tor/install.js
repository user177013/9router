// Cross-OS auto-installer for the Tor Expert Bundle.
//
// Mirrors src/lib/warp/install.js: pinned version, SHA-256 verified against
// the release's published checksums file, pure-JS extraction (node:zlib + a
// minimal ustar reader) so no `tar` binary is required. The Expert Bundle is a
// tree (tor/, data/, docs/, debug/, tor/pluggable_transports/) — only the
// daemon, its runtime libraries, and geoip data are extracted so the install
// stays small; debug symbols and pluggable transports are skipped.
//
// Integrity posture: the version is PINNED, and every download is verified
// against dist.torproject.org's sha256sums-signed-build.txt before extraction.
// A missing checksum entry or mismatch fails closed.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { getDataDir } from "../dataDir.js";

export const TOR_VERSION = "16.0.4";
const DIST_BASE = `https://dist.torproject.org/torbrowser/${TOR_VERSION}`;
const SKIP_PREFIXES = ["debug/", "docs/", "tor/pluggable_transports/"];

let inflight = null;

function bundleDirPath() {
  return path.join(getDataDir(), "tor", "bundle");
}

// Precondition: platform/arch describe a supported host.
// Postcondition: { os, arch } matching the Tor Expert Bundle asset naming.
// Errors: throws on unsupported platforms or architectures.
export function torPlatformTarget(platform = process.platform, arch = process.arch) {
  const osName = { win32: "windows", darwin: "macos", linux: "linux" }[platform];
  if (!osName) throw new Error(`Tor auto-install unsupported on ${platform}`);
  const archName = { x64: "x86_64", arm64: "aarch64", ia32: "i686" }[arch];
  if (!archName) throw new Error(`Tor auto-install unsupported on ${arch}`);
  return { os: osName, arch: archName };
}

export function torBundleAssetName(target = torPlatformTarget()) {
  return `tor-expert-bundle-${target.os}-${target.arch}-${TOR_VERSION}.tar.gz`;
}

export function torBundleBinaryPath(target = torPlatformTarget()) {
  return path.join(bundleDirPath(), "tor", target.os === "windows" ? "tor.exe" : "tor");
}

// Parse `<64-hex>  <filename>` checksum lines into a name→hex map. Tor's
// published file has used escaped underscores (`\_`) historically, so unescape
// before storing the key.
export function parseTorChecksums(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+(.+)$/);
    if (match) map.set(match[2].replace(/\\_/g, "_"), match[1]);
  }
  return map;
}

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function verifyIntegrity(buf, checksums, assetName) {
  const expected = checksums.get(assetName);
  if (!expected) throw new Error(`no pinned checksum for ${assetName} — refusing to install`);
  if (sha256Hex(buf) !== expected.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${assetName} — refusing to install`);
  }
}

function entryName(header) {
  const name = header.subarray(0, 100).toString("utf8").replace(/[\0 ]+$/g, "");
  const prefix = header.subarray(345, 500).toString("utf8").replace(/[\0 ]+$/g, "");
  const joined = prefix ? `${prefix}/${name}` : name;
  return joined.replace(/^\.\/+/, "");
}

function safeTarget(baseDir, rel) {
  if (!rel || rel.startsWith("/") || rel.includes("\\")) return null;
  if (rel.split("/").includes("..")) return null;
  const target = path.resolve(baseDir, rel);
  if (target !== baseDir && !target.startsWith(baseDir + path.sep)) return null;
  return target;
}

/**
 * Extract the daemon and runtime data from a verified Tor Expert Bundle.
 *
 * Preconditions: `tarGz` is a gzip-compressed ustar archive; `outDir` is a
 *   writable directory (created if absent).
 * Postconditions: regular files under `tor/` (minus pluggable_transports) and
 *   `data/` are written under `outDir`; skipped trees (`debug/`, `docs/`,
 *   `tor/pluggable_transports/`) and path-traversal entries are ignored.
 *   Executable bit is set on the tor binary and shared libraries on non-Windows.
 * Errors: throws if the archive cannot be gunzipped.
 */
export function extractTorBundle(tarGz, outDir) {
  const buf = zlib.gunzipSync(tarGz);
  const isWin = process.platform === "win32";
  const base = path.resolve(outDir);
  fs.mkdirSync(base, { recursive: true });
  const extracted = [];
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rel = entryName(header);
    const typeflag = String.fromCharCode(header[156]);
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0+$/g, "").trim(), 8) || 0;
    const dataStart = offset + 512;
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (!rel) continue;
    if (SKIP_PREFIXES.some((prefix) => rel === prefix.slice(0, -1) || rel.startsWith(prefix))) continue;
    const target = safeTarget(base, rel);
    if (!target) continue;
    if (typeflag === "5" || rel.endsWith("/")) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "8") continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf.subarray(dataStart, dataStart + size));
    if (!isWin) {
      const executable = rel === "tor/tor" || (rel.startsWith("tor/") && (rel.endsWith(".dylib") || /\.so(\.|$)/.test(rel)));
      fs.chmodSync(target, executable ? 0o755 : 0o644);
    }
    extracted.push(rel);
  }
  return extracted;
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`);
  return res.text();
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// Preconditions: called when no tor binary (bundle or system) is available.
// Postconditions: verified bundle extracted under <DATA_DIR>/tor/bundle; returns
//   the tor binary path. Single-flight across concurrent callers.
// Errors: throws on unsupported platform / missing asset / checksum mismatch /
// network failure (fail-closed — nothing unverified is written).
export async function ensureTorBinaries() {
  let target;
  try {
    target = torPlatformTarget();
  } catch (e) {
    throw e;
  }
  const binPath = torBundleBinaryPath(target);
  if (fs.existsSync(binPath)) return binPath;
  if (inflight) return inflight;

  inflight = (async () => {
    const assetName = torBundleAssetName(target);
    const checksums = parseTorChecksums(await fetchText(`${DIST_BASE}/sha256sums-signed-build.txt`));
    const buf = await fetchBuffer(`${DIST_BASE}/${assetName}`);
    verifyIntegrity(buf, checksums, assetName);

    const bundleDir = bundleDirPath();
    const tmpDir = `${bundleDir}.tmp`;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    extractTorBundle(buf, tmpDir);
    const tmpBin = path.join(tmpDir, "tor", target.os === "windows" ? "tor.exe" : "tor");
    if (!fs.existsSync(tmpBin)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`${assetName} did not contain ${path.relative(tmpDir, tmpBin)}`);
    }
    fs.rmSync(bundleDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, bundleDir);
    return binPath;
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}

// Best-effort wrapper: returns true when the bundle binary is present after
// this call, false on any failure (offline host, unsupported platform).
export async function tryAutoInstall() {
  try {
    await ensureTorBinaries();
    return true;
  } catch (e) {
    console.warn(`[TOR] auto-install of Tor Expert Bundle failed: ${String(e.message || e)}`);
    return false;
  }
}
