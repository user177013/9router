// Tor hop engine: a local `tor` child process (Expert Bundle or system
// install) exposing an HTTP CONNECT tunnel on 127.0.0.1:42911 and a control
// port on 127.0.0.1:42912.
//
// Unlike WARP there is no account registration and no blue-green slot pair:
// `SIGNAL NEWNYM` marks existing circuits dirty so new streams get fresh
// circuits while in-flight streams keep their old circuit until they close.
// That gives the same "never tear down an active stream" guarantee with a
// single tunnel port, so hop() is just a control-port signal. Identity
// verification is best-effort (a probe fills the dashboard IP; a failed probe
// never fails the hop).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../dataDir.js";
import { torControlSession, parseBootstrapProgress } from "./control.js";
import { createTorDiagnosticRecord, isTorTransportError } from "./diagnostics.js";
import { torBundleBinaryPath, torPlatformTarget } from "./install.js";

export { isTorTransportError };

const PROXY_PORT = Number(process.env.TOR_PROXY_PORT) > 0 ? Number(process.env.TOR_PROXY_PORT) : 42911;
const CONTROL_PORT = Number(process.env.TOR_CONTROL_PORT) > 0 ? Number(process.env.TOR_CONTROL_PORT) : 42912;
const EGRESS_URL = "https://check.torproject.org/api/ip";
const READY_TIMEOUT_MS = Number(process.env.TOR_READY_TIMEOUT_MS) > 0
  ? Number(process.env.TOR_READY_TIMEOUT_MS)
  : 60 * 1000;
const HOP_COOLDOWN_MS = 12 * 1000; // > Tor's compiled 10s MAX_SIGNEWNYM_RATE
const DEFAULT_MAX_HOPS = 3;
const HEAL_COOLDOWN_MS = 30 * 1000;
const RESTART_DELAY_MS = 3000;
const MAX_STDERR_CHARS = 4096;
const PROBE_TIMEOUT_MS = 10 * 1000;

const dir = path.join(getDataDir(), "tor");
const dataDir = path.join(dir, "data");
const torrcPath = path.join(dir, "torrc");
const cookiePath = path.join(dir, "control_auth_cookie");
const logPath = path.join(dir, "tor.log");

const state = {
  child: null,
  startedAt: null,
  hops: 0,
  lastHopAt: 0,
  lastIp: null,
  lastError: null,
  starting: null,
  healing: null,
  lastHealAt: 0,
  reconnecting: null,
  lastReconnectAt: 0,
  binaryPath: null,
  stderr: "",
  // Egress identity serving new traffic: a monotonic id bumped when the exit
  // IP changes or a NEWNYM rotation lands, so request details can tell "same
  // egress" from "rotated circuit". In-memory like the rest of state.
  identitySeq: 0,
  activeIp: null,
  activeSince: null,
};
let restartTimer = null;

function log(tag, msg) {
  console.log(`${new Date().toISOString().slice(11, 23)} [TOR] ${tag} | ${msg}`);
}

export function logTorDiagnostic(event, error, context = {}) {
  const record = createTorDiagnosticRecord(event, error, context);
  log(event, record.response.error);
  return import("../db/repos/requestDetailsRepo.js")
    .then(({ saveRequestDetail }) => saveRequestDetail(record, { force: true }))
    .catch((persistError) => {
      console.error(`[TOR] LOG | failed to persist ${event}: ${persistError.message || persistError}`);
    });
}

function stderrTail(value) {
  return String(value || "")
    .replace(/(private[\s_-]*key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(-MAX_STDERR_CHARS);
}

export function torProxyUrl(port = PROXY_PORT) {
  return `http://127.0.0.1:${port}`;
}

function bundleBinPath() {
  try {
    return torBundleBinaryPath(torPlatformTarget());
  } catch {
    return null;
  }
}

function systemTorCandidates() {
  if (process.platform === "win32") {
    return [
      "C:\\Program Files\\Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe",
      "C:\\Program Files (x86)\\Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe",
    ];
  }
  return ["/usr/bin/tor", "/usr/local/bin/tor", "/opt/homebrew/bin/tor", "/snap/bin/tor"];
}

// Binary precedence: env override → verified Expert Bundle → system tor.
// Returns null when none is installed (caller triggers auto-install or fails).
export function findTorBinary() {
  const override = String(process.env.TOR_BIN_PATH || "").trim();
  if (override && fs.existsSync(override)) return override;
  const bundled = bundleBinPath();
  if (bundled && fs.existsSync(bundled)) return bundled;
  for (const candidate of systemTorCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

let autoInstallPromise = null;

async function ensureRuntime() {
  let bin = findTorBinary();
  if (bin) return bin;

  if (!autoInstallPromise) {
    autoInstallPromise = import("./install.js")
      .then((mod) => mod.ensureTorBinaries())
      .catch((e) => { autoInstallPromise = null; throw e; });
  }
  try {
    await autoInstallPromise;
  } catch (e) {
    logTorDiagnostic("INSTALL", `auto-install failed: ${String(e.message || e)}`);
  }
  bin = findTorBinary();
  if (!bin) {
    throw new Error(
      `tor binary not found — auto-install failed or unsupported platform; ` +
      `run \`9router tor setup\` in a terminal on this host (or set TOR_BIN_PATH)`
    );
  }
  return bin;
}

function quoteTorrcPath(value) {
  return `"${String(value).replace(/\\/g, "/").replace(/"/g, "")}"`;
}

// One torrc per engine. Only HTTPTunnelPort is opened: every 9router consumer
// (undici ProxyAgent, proxy tests, wreq-js) speaks HTTP CONNECT, while
// SocksPort 0 avoids colliding with a system Tor on 9050.
function writeTorrc(bin) {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const lines = [
    `DataDirectory ${quoteTorrcPath(dataDir)}`,
    `HTTPTunnelPort 127.0.0.1:${PROXY_PORT}`,
    "SocksPort 0",
    `ControlPort 127.0.0.1:${CONTROL_PORT}`,
    "CookieAuthentication 1",
    `CookieAuthFile ${quoteTorrcPath(cookiePath)}`,
    `Log notice file ${quoteTorrcPath(logPath)}`,
    "SafeLogging 1",
    "AvoidDiskWrites 1",
  ];

  // GeoIP databases live beside the bundle binary; a system tor has its own.
  const bundleDir = path.dirname(path.dirname(bin));
  const geoip = path.join(bundleDir, "data", "geoip");
  const geoip6 = path.join(bundleDir, "data", "geoip6");
  if (fs.existsSync(geoip)) lines.push(`GeoIPFile ${quoteTorrcPath(geoip)}`);
  if (fs.existsSync(geoip6)) lines.push(`GeoIPv6File ${quoteTorrcPath(geoip6)}`);

  fs.writeFileSync(torrcPath, `${lines.join("\n")}\n`);
}

// The Linux Expert Bundle ships libssl/libcrypto/libevent next to tor with no
// $ORIGIN RUNPATH, so the child needs its own directory on LD_LIBRARY_PATH.
function spawnEnv(bin) {
  const env = { ...process.env };
  const bundled = bundleBinPath();
  if (bundled && path.resolve(bin) === path.resolve(bundled) && process.platform !== "win32") {
    const libDir = path.dirname(bin);
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${libDir}:${env.LD_LIBRARY_PATH}` : libDir;
  }
  return env;
}

function spawnChild(bin) {
  const child = spawn(bin, ["-f", torrcPath], {
    cwd: dir,
    env: spawnEnv(bin),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const runtime = { child, startedAt: new Date().toISOString(), stderr: "" };
  state.child = runtime;
  state.startedAt = runtime.startedAt;
  state.stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    runtime.stderr = `${runtime.stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
    state.stderr = runtime.stderr;
  });
  child.on("error", (error) => {
    if (state.child !== runtime) return;
    state.child = null;
    logTorDiagnostic("TOR_SPAWN", error, { stderr: stderrTail(runtime.stderr) });
  });
  child.on("close", (code, signal) => {
    if (state.child !== runtime) return;
    state.child = null;
    logTorDiagnostic("TOR_EXIT", `tor exited (code=${code ?? "?"} signal=${signal ?? "-"})`, {
      code,
      signal,
      stderr: stderrTail(runtime.stderr),
    });
    if (!state.starting && !state.healing && !state.reconnecting) scheduleRestart();
  });
  return child;
}

function stopChild() {
  const runtime = state.child;
  if (!runtime) return;
  state.child = null;
  try { runtime.child.kill(); } catch { }
}

function scheduleRestart() {
  if (restartTimer || state.starting || state.healing || state.reconnecting || state.child) return;
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    if (state.child || state.starting || state.healing || state.reconnecting) return;
    try {
      await start();
    } catch (e) {
      state.lastError = String(e.message || e);
      logTorDiagnostic("RESTART", `auto-restart failed: ${state.lastError}`, { code: e.code });
    }
  }, RESTART_DELAY_MS);
  if (restartTimer.unref) restartTimer.unref();
}

// A crashed 9router leaves an orphaned tor bound to our ports, which would make
// a later start silently reuse the old process/circuits. Kill only processes
// whose command line carries THIS engine's torrc, so a system tor survives.
async function killStaleTor() {
  if (/['";`$]/.test(torrcPath)) return;
  try {
    const { execFile } = await import("node:child_process");
    if (process.platform === "win32") {
      await new Promise((resolve) => {
        execFile(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            `Get-CimInstance Win32_Process -Filter "Name='tor.exe'" | ` +
              `Where-Object { $_.CommandLine -like '*${torrcPath}*' } | ` +
              `ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
          ],
          { windowsHide: true },
          () => resolve()
        );
      });
    } else {
      await new Promise((resolve) => {
        execFile("pkill", ["-f", torrcPath], () => resolve());
      });
    }
  } catch { }
}

async function readBootstrapProgress() {
  const [reply] = await torControlSession({
    port: CONTROL_PORT,
    cookiePath,
    commands: ["GETINFO status/bootstrap-phase"],
    timeoutMs: 3000,
  });
  return parseBootstrapProgress(reply);
}

// Best-effort egress check through the HTTP tunnel. Returns null on any
// failure; callers must not treat a probe failure as tunnel failure.
async function probeEgress(timeoutMs = PROBE_TIMEOUT_MS) {
  const { ProxyAgent, request } = await import("undici");
  const dispatcher = new ProxyAgent(torProxyUrl());
  try {
    const res = await request(EGRESS_URL, {
      dispatcher,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) return null;
    const text = await res.body.text();
    const data = JSON.parse(text);
    if (!data?.IP) return null;
    return { ip: data.IP, isTor: data.IsTor === true };
  } catch {
    return null;
  } finally {
    try { await dispatcher.close(); } catch { }
  }
}

async function waitReady(deadlineMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + deadlineMs;
  let lastError = null;
  while (Date.now() < deadline) {
    // Child exiting mid-wait must fail fast rather than ride a foreign tor.
    if (!state.child) return null;
    try {
      const progress = await readBootstrapProgress();
      if (progress === 100) {
        const egress = await probeEgress(PROBE_TIMEOUT_MS).catch(() => null);
        return { ip: egress?.ip || null, isTor: egress?.isTor === true };
      }
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (lastError) throw lastError;
  return null;
}

async function start() {
  const bin = await ensureRuntime();
  state.binaryPath = bin;
  writeTorrc(bin);
  await killStaleTor();
  spawnChild(bin);
  let ready;
  try {
    ready = await waitReady();
  } catch (error) {
    stopChild();
    logTorDiagnostic("READINESS", error, { port: CONTROL_PORT, code: error.code });
    throw new Error(`Tor readiness probe failed: ${error.message || error}`);
  }
  if (!ready) {
    stopChild();
    const error = new Error(
      `tor tunnel not ready within ${Math.round(READY_TIMEOUT_MS / 1000)}s (port ${PROXY_PORT} in use? network blocked?)`
    );
    logTorDiagnostic("READINESS", error, { port: CONTROL_PORT });
    throw error;
  }
  state.lastIp = ready.ip;
  state.lastError = null;
  noteActiveEgress(ready.ip);
  log("START", `tunnel up via ${torProxyUrl()} | egress ${ready.ip || "unknown"}`);
  return ready;
}

// Record the egress serving new traffic. A plain start/heal only bumps
// identitySeq when the exit IP actually changed (a restart can land on the
// same exit); an explicit NEWNYM rotation passes rotated=true so the hop is
// visible even when Tor happened to pick the same exit again.
function noteActiveEgress(ip, { rotated = false } = {}) {
  if (!rotated && !ip) return;
  if (!rotated && state.activeIp === ip) return;
  state.identitySeq += 1;
  state.activeIp = ip || null;
  state.activeSince = new Date().toISOString();
}

// Single-flight so concurrent pool resolutions spawn only one tor process.
export async function ensureStarted() {
  if (state.reconnecting && (await state.reconnecting) && state.child) return true;
  if (state.healing && (await state.healing) && state.child) return true;
  if (state.child) return true;
  if (state.starting) return await state.starting;
  state.starting = start()
    .then(() => true)
    .catch((e) => {
      state.lastError = String(e.message || e);
      logTorDiagnostic("START", `failed: ${state.lastError}`, { code: e.code });
      return false;
    })
    .finally(() => { state.starting = null; });
  return await state.starting;
}

/**
 * Restart the tor process in place after a request observed a transport
 * failure through it.
 *
 * Preconditions: `port` is the tunnel port the failed request rode.
 * Postconditions: resolves true only when the restarted daemon reached
 *   bootstrap. Never rejects; concurrent callers share one in-flight attempt.
 * Side effects: kills and respawns the tor child; on Windows/Unix this also
 *   clears stale sockets/Tor state held by the old process.
 */
export function healTorAfterTransportFailure(port) {
  if (port == null || port !== PROXY_PORT) return Promise.resolve(false);
  if (state.healing) return state.healing;
  if (state.starting || state.reconnecting || !state.child) return Promise.resolve(false);
  if (Date.now() - state.lastHealAt < HEAL_COOLDOWN_MS) return Promise.resolve(false);
  state.lastHealAt = Date.now();
  // Remove/kill synchronously, before any await: a concurrent ensureStarted()
  // must never observe the stale child and route to it mid-restart.
  stopChild();
  state.healing = (async () => {
    try {
      await start();
      log("HEAL", `tunnel restarted after transport failure | egress ${state.lastIp || "unknown"}`);
      return true;
    } catch (e) {
      state.lastError = String(e.message || e);
      logTorDiagnostic("HEAL_RESTART", `heal restart failed: ${state.lastError}`, { code: e.code });
      return false;
    } finally {
      state.healing = null;
    }
  })();
  return state.healing;
}

/**
 * On-demand reconnect: kill and respawn the tor daemon (fresh circuits and a
 * fresh process). Unlike heal this ignores the transport-failure cooldown and
 * is meant for the dashboard "Reconnect" button.
 *
 * Postconditions: resolves { ok: true, ip } on a ready daemon, or
 *   { ok: false, error }. Never rejects.
 */
export async function reconnect() {
  if (state.reconnecting) return await state.reconnecting;
  state.lastReconnectAt = Date.now();
  state.reconnecting = (async () => {
    try {
      const bin = await ensureRuntime();
      state.binaryPath = bin;
      stopChild();
      await start();
      log("RECONNECT", `reconnected | egress ${state.lastIp || "unknown"}`);
      return { ok: true, ip: state.lastIp };
    } catch (e) {
      state.lastError = String(e.message || e);
      logTorDiagnostic("RECONNECT", state.lastError, { code: e.code });
      return { ok: false, error: state.lastError };
    } finally {
      state.reconnecting = null;
    }
  })();
  return await state.reconnecting;
}

/**
 * Rotate Tor circuits without restarting the daemon.
 *
 * Preconditions: none (starts the daemon when needed).
 * Postconditions: SIGNAL NEWNYM was accepted by the control port; resolves
 *   { ok: true, ip, rotated: true } where `ip` is the best-effort observed
 *   egress after the signal (null when the probe failed or timed out).
 * Side effects: marks existing circuits dirty; new streams ride fresh
 *   circuits while already-open streams keep their old circuit.
 * Errors: returns { ok: false, error } on cooldown, start failure, or a
 *   rejected control command. Never rejects.
 */
export async function hop({ force = false, cooldownMs = HOP_COOLDOWN_MS } = {}) {
  if (!force && Date.now() - state.lastHopAt < cooldownMs) {
    return { ok: false, error: `cooldown (${Math.ceil((cooldownMs - (Date.now() - state.lastHopAt)) / 1000)}s)` };
  }
  state.lastHopAt = Date.now();
  if (!(await ensureStarted())) {
    return { ok: false, error: state.lastError || "Tor tunnel not running" };
  }
  try {
    await torControlSession({ port: CONTROL_PORT, cookiePath, commands: ["SIGNAL NEWNYM"] });
  } catch (e) {
    // Best-effort fallback: if the control signal fails (e.g. a wedged
    // daemon), restart the process instead of giving up on the 429 retry.
    state.lastError = String(e.message || e);
    logTorDiagnostic("HOP", state.lastError, { port: CONTROL_PORT });
    const restarted = await reconnect();
    if (!restarted.ok) return { ok: false, error: restarted.error || state.lastError };
    state.hops += 1;
    state.lastError = null;
    noteActiveEgress(state.lastIp, { rotated: true });
    log("HOP", `control failed, daemon reconnected (hops=${state.hops}) | egress ${state.lastIp || "unknown"}`);
    return { ok: true, ip: state.lastIp, rotated: true, restarted: true };
  }
  state.hops += 1;
  state.lastError = null;
  // Best-effort confirmation only — a slow/flaky probe must not fail the hop.
  const egress = await probeEgress(PROBE_TIMEOUT_MS).catch(() => null);
  if (egress?.ip) state.lastIp = egress.ip;
  noteActiveEgress(egress?.ip || state.lastIp, { rotated: true });
  log("HOP", `NEWNYM sent (hops=${state.hops}) | egress ${state.lastIp || "unknown"}`);
  return { ok: true, ip: state.lastIp, rotated: true };
}

// Active-slot URL/port: what new traffic should follow. The stored pool URL is
// only a "this is the Tor pool" marker; consumers read this instead.
export function getActiveTorPort() {
  return PROXY_PORT;
}

export function getActiveTorUrl() {
  return torProxyUrl(PROXY_PORT);
}

/**
 * Immutable snapshot of the Tor egress currently serving new traffic. Mirrors
 * getActiveEgress() in the WARP engine so the chat loop can record one shape
 * regardless of which tunnel type the connection's pool uses.
 * Preconditions: none. Postconditions: never throws; `ip`/`since` may be null
 * before the first probe succeeds.
 */
export function getActiveEgress() {
  return {
    type: "tor",
    port: PROXY_PORT,
    identitySeq: state.identitySeq,
    ip: state.activeIp,
    since: state.activeSince,
  };
}

// Returns the Tor tunnel port when this credential is bound to an active tor
// pool, otherwise null. Mirrors activeWarpPortFor for the chat loop.
export async function activeTorPortFor(credentials) {
  const poolId = credentials?.providerSpecificData?.connectionProxyPoolId;
  if (!poolId) return null;
  const { getProxyPoolById } = await import("@/models");
  const pool = await getProxyPoolById(poolId).catch(() => null);
  if (!pool || pool.type !== "tor" || pool.isActive === false) return null;
  return PROXY_PORT;
}

export async function stop() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  stopChild();
  log("STOP", "tor stopped");
}

export function getStatus() {
  return {
    running: !!state.child,
    pid: state.child?.child?.pid || null,
    startedAt: state.startedAt,
    activePort: PROXY_PORT,
    activeProxyUrl: torProxyUrl(PROXY_PORT),
    // Backward-compatible field matching the WARP status payload shape.
    proxyUrl: torProxyUrl(PROXY_PORT),
    controlPort: CONTROL_PORT,
    hops: state.hops,
    lastHopAt: state.lastHopAt ? new Date(state.lastHopAt).toISOString() : null,
    reconnecting: !!state.reconnecting,
    lastReconnectAt: state.lastReconnectAt ? new Date(state.lastReconnectAt).toISOString() : null,
    healing: !!state.healing,
    lastHealAt: state.lastHealAt ? new Date(state.lastHealAt).toISOString() : null,
    lastIp: state.lastIp,
    lastError: state.lastError,
    binaryPath: state.binaryPath,
    dataDir: dir,
  };
}

// Same classification as WARP's hop trigger: 429 always rotates; limit wording
// without a 429 still rotates; 402 billing and 403 FreeTierError do not.
export function isLimitLike(status, errorText) {
  if (status === 429) return true;
  const t = String(errorText || "").toLowerCase();
  return /usage limit|rate limit|too many requests/.test(t);
}

/**
 * Hook for the chat loop: did this request fail with a limit error on a
 * connection whose proxy pool is an active tor pool with autoHop on, and are
 * hops left for this request? If so, rotate Tor circuits and tell the caller
 * to retry the same connection.
 */
export async function maybeTorHopRetry(credentials, result, hopsUsed) {
  const poolId = credentials?.providerSpecificData?.connectionProxyPoolId;
  if (!poolId) return false;

  const { getProxyPoolById } = await import("@/models");
  const pool = await getProxyPoolById(poolId).catch(() => null);
  if (!pool || pool.type !== "tor" || pool.isActive === false) return false;
  if (pool.autoHop === false) return false;

  const maxHops = Number(pool.maxHops) > 0 ? Number(pool.maxHops) : DEFAULT_MAX_HOPS;
  if (hopsUsed >= maxHops) return false;
  if (!isLimitLike(result?.status, result?.error)) return false;

  const name = credentials.connectionName || credentials.connectionId;
  log("HOP", `limit (${result.status}) on ${name}, hop ${hopsUsed + 1}/${maxHops}`);
  const r = await hop();
  return r.ok;
}
