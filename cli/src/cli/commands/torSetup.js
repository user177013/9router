const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

const HELP = `
Usage: 9router tor setup

Download the Tor Expert Bundle for this machine. Normally the server
auto-installs it on first use — run this only if auto-install fails
(offline host, unsupported platform, or a stale partial download).
`;

// Keep in lockstep with src/lib/tor/install.js.
const TOR_VERSION = "16.0.4";
const DIST_BASE = `https://dist.torproject.org/torbrowser/${TOR_VERSION}`;
const SKIP_PREFIXES = ["debug/", "docs/", "tor/pluggable_transports/"];

function getPlatformTarget(platform = process.platform, architecture = process.arch) {
  const osName = { win32: "windows", darwin: "macos", linux: "linux" }[platform];
  if (!osName) {
    throw new Error(`Unsupported operating system: ${platform}`);
  }
  const archName = { x64: "x86_64", arm64: "aarch64", ia32: "i686" }[architecture];
  if (!archName) {
    throw new Error(`Unsupported architecture: ${architecture}`);
  }
  return {
    os: osName,
    arch: archName,
    executableExtension: platform === "win32" ? ".exe" : "",
  };
}

function getDataDir(platform) {
  const configuredDir = process.env.DATA_DIR;
  if (configuredDir && !(platform === "win32" && configuredDir.startsWith("/"))) {
    return configuredDir;
  }
  if (configuredDir) {
    console.warn(`[DATA_DIR] '${configuredDir}' is a Unix path on Windows; using the default data directory.`);
  }
  if (platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "9router");
  }
  return path.join(os.homedir(), ".9router");
}

function getBundleDir(platform = process.platform) {
  return path.join(getDataDir(platform), "tor", "bundle");
}

function getBundleBinaryPath(target = getPlatformTarget()) {
  return path.join(getBundleDir(), "tor", `tor${target.executableExtension}`);
}

function parseChecksums(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-f]{64})\s+(.+)$/);
    if (match) map.set(match[2].replace(/\\_/g, "_"), match[1]);
  }
  return map;
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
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
 * Extract daemon + runtime data from a verified Tor Expert Bundle using only
 * node:zlib (no `tar` binary). Mirrors src/lib/tor/install.js.
 */
async function extractTorBundle(tarGz, outDir) {
  const buf = zlib.gunzipSync(tarGz);
  const isWin = process.platform === "win32";
  const base = path.resolve(outDir);
  await fs.mkdir(base, { recursive: true });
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
      await fs.mkdir(target, { recursive: true });
      continue;
    }
    if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "8") continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, buf.subarray(dataStart, dataStart + size));
    if (!isWin) {
      const executable =
        rel === "tor/tor" ||
        (rel.startsWith("tor/") && (rel.endsWith(".dylib") || /\.so(\.|$)/.test(rel)));
      await fs.chmod(target, executable ? 0o755 : 0o644);
    }
  }
}

async function installTorBinaries(platform = process.platform, architecture = process.arch) {
  const target = getPlatformTarget(platform, architecture);
  const bundleDir = getBundleDir(platform);
  const assetName = `tor-expert-bundle-${target.os}-${target.arch}-${TOR_VERSION}.tar.gz`;

  console.log(`==> ${assetName}`);
  const checksumRes = await fetch(`${DIST_BASE}/sha256sums-signed-build.txt`);
  if (!checksumRes.ok) {
    throw new Error(`Checksum download failed: ${checksumRes.status} ${checksumRes.statusText}`);
  }
  const checksums = parseChecksums(await checksumRes.text());
  const expected = checksums.get(assetName);
  if (!expected) {
    throw new Error(`No pinned checksum entry for ${assetName}`);
  }

  const bundleRes = await fetch(`${DIST_BASE}/${assetName}`);
  if (!bundleRes.ok) {
    throw new Error(`Download failed for ${assetName}: ${bundleRes.status} ${bundleRes.statusText}`);
  }
  const bundleBuffer = Buffer.from(await bundleRes.arrayBuffer());
  if (sha256Hex(bundleBuffer) !== expected.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${assetName} — refusing to install`);
  }

  const tmpDir = `${bundleDir}.tmp`;
  await fs.rm(tmpDir, { recursive: true, force: true });
  await extractTorBundle(bundleBuffer, tmpDir);
  const tmpBin = path.join(tmpDir, "tor", `tor${target.executableExtension}`);
  try {
    await fs.access(tmpBin);
  } catch {
    await fs.rm(tmpDir, { recursive: true, force: true });
    throw new Error(`${assetName} did not contain tor/${path.basename(tmpBin)}`);
  }
  await fs.rm(bundleDir, { recursive: true, force: true });
  await fs.rename(tmpDir, bundleDir);

  console.log(`\nTor Expert Bundle installed in ${bundleDir}`);
  console.log('Next: open the dashboard → Proxy Pools → "Tor", save the pool, and bind it to a connection.');
  console.log("The first use starts a local tor daemon on HTTPTunnelPort 127.0.0.1:42911 (control 42912).");
  console.log("Optional egress check: curl -x http://127.0.0.1:42911 https://check.torproject.org/api/ip");
}

async function run(argv = []) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (argv.length > 0) {
    throw new Error(`Unknown option: ${argv[0]}\n${HELP}`);
  }
  await installTorBinaries();
  return 0;
}

module.exports = {
  DIST_BASE,
  TOR_VERSION,
  extractTorBundle,
  getBundleBinaryPath,
  getBundleDir,
  getPlatformTarget,
  installTorBinaries,
  parseChecksums,
  run,
  sha256Hex,
};
