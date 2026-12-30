// Cloudflare WARP hop engine: wgcf (account/profile) + wireproxy (userspace
// WireGuard exposed as an HTTP CONNECT proxy). Ported from openhop's zen_hop /
// warp_keeper — same idea, but the outbound identity lives in a wireproxy
// child process instead of the warp-cli system client, so it runs on any
// Linux box (Crostini/VPS) and in dev on Windows without the WARP app.
//
// Blue-green cutover: two local proxy slots (ports PROXY_PORT and PROXY_PORT+1)
// are used as a pair. A hop registers a fresh identity into the *inactive*
// slot and only flips `activePort` to it once that slot is ready, so in-flight
// streams keep riding the old slot until they drain. The old slot is reaped as
// soon as its in-flight refcount reaches zero (with a hard backstop timer), so
// a hop can never reset an actively-streaming connection.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../dataDir.js";
import { createWarpDiagnosticRecord, isWarpTransportError } from "./diagnostics.js";
import {
  diagnoseBinaryMissing,
  diagnosePermission,
  diagnosePortInUse,
  diagnoseWarpReadiness,
  diagnoseWgcfFailure,
  diagnosisError,
  findFreePorts,
  formatDiagnosis,
  summarizeDiagnosis,
  waitForPortFree,
} from "../network/tunnelDiagnosis.js";

export { isWarpTransportError };

// 40000 is WARP's own local-proxy default (warp-svc) — must not collide.
const DEFAULT_PROXY_PORT = Number(process.env.WARP_PROXY_PORT) > 0 ? Number(process.env.WARP_PROXY_PORT) : 42901;
const TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
const READY_TIMEOUT_MS = 25 * 1000;
const HOP_COOLDOWN_MS = 45 * 1000;
const DEFAULT_MAX_HOPS = 3;
// Hard backstop: even a stuck in-flight stream must not pin a retired slot
// forever. Bounded by the undici keep-alive / stall timeouts in practice.
const RETIRE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_STDERR_CHARS = 4096;

const dir = path.join(getDataDir(), "warp");
const binDir = path.join(dir, "bin");
const ACCOUNT_TOML = path.join(dir, "wgcf-account.toml");
const PROFILE_CONF = path.join(dir, "wgcf-profile.conf");

// In-memory state, like connectionProxy's rotation state (resets on restart).
// The active slot is what new traffic follows; the other slot may be draining.
// `basePort` is the first slot of the blue-green pair; a detected port conflict
// moves it (and the pair with it) so the engine can recover without manual setup.
const state = {
  basePort: DEFAULT_PROXY_PORT,
  activePort: DEFAULT_PROXY_PORT,
  tunnels: new Map(),     // port -> { child, startedAt, stderr, exit }
  refs: new Map(),        // port -> in-flight request count
  hops: 0,
  lastHopAt: 0,
  lastIp: null,
  lastError: null,
  lastDiagnosis: null,    // diagnosis record for the most recent startup failure
  starting: null,
  healing: null,          // in-flight heal restart promise (resolves bool) or null
  lastHealAt: 0,
  // Egress identity serving new traffic. `activeIp` is deliberately separate
  // from `lastIp`: a hop probes the inactive slot and updates lastIp before
  // deciding whether to cut over, so lastIp can name a discarded slot. These
  // two only move when the slot serving traffic actually changes.
  // `identitySeq` is a monotonic id bumped only when the egress IP changes, so
  // request details can tell "same IP" from "new IP" by comparing seq values.
  // In-memory like the rest of state: a process restart starts over at 0.
  identitySeq: 0,
  activeIp: null,
  activeSince: null,
};
const restartTimers = new Map(); // port -> timeout (auto-restart of active slot)
const retireTimers = new Map();  // port -> timeout (drain backstop)

// Delay before auto-restart after an unexpected child exit. Gives the OS
// time to release the port so the new wireproxy can bind without EADDRINUSE.
const RESTART_DELAY_MS = 3000;
// Minimum gap between heal attempts. A restart that passes readiness yet
// still transport-fails (broken upstream path, not the tunnel) must not
// churn wireproxy on every request.
const HEAL_COOLDOWN_MS = 30 * 1000;

function log(tag, msg) {
  console.log(`${new Date().toISOString().slice(11, 23)} [WARP] ${tag} | ${msg}`);
}

export function logWarpDiagnostic(event, error, context = {}) {
  const record = createWarpDiagnosticRecord(event, error, context);
  log(event, record.response.error);
  return import("../db/repos/requestDetailsRepo.js")
    .then(({ saveRequestDetail }) => saveRequestDetail(record, { force: true }))
    .catch((persistError) => {
      console.error(`[WARP] LOG | failed to persist ${event}: ${persistError.message || persistError}`);
    });
}

function stderrTail(value) {
  return String(value || "")
    .replace(/(private[\s_-]*key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .slice(-MAX_STDERR_CHARS);
}

function binName(name) {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function urlFor(port) {
  return `http://127.0.0.1:${port}`;
}

// The two slots of the blue-green pair. The identity being cut over to is
// always the *other* slot, so the active tunnel is never killed mid-hop.
function slotPorts() {
  return [state.basePort, state.basePort + 1];
}

// One conf per slot so each wireproxy binds its own port and can be killed
// independently without disturbing the sibling slot. Keyed by the actual port
// (not slot letter) so a relocated pair never collides with a draining tunnel
// that still owns the old A/B file name.
function confPathFor(port) {
  return path.join(dir, `wireproxy-${port}.conf`);
}

// Binary locations: env override first, then <DATA_DIR>/warp/bin (what
// scripts/warp-setup.mjs downloads into).
function findBin(name) {
  const override = String(process.env[`WARP_${name.toUpperCase()}_PATH`] || "").trim();
  if (override && fs.existsSync(override)) return override;
  const p = path.join(binDir, binName(name));
  return fs.existsSync(p) ? p : null;
}

let autoInstallPromise = null;

async function ensureRuntime() {
  let wgcf = findBin("wgcf");
  let wireproxy = findBin("wireproxy");
  if (wgcf && wireproxy) return { wgcf, wireproxy };

  // Auto-install on first use. Single-flight so concurrent callers share one
  // download; null the promise on failure so a later call can retry.
  if (!autoInstallPromise) {
    autoInstallPromise = import("./install.js")
      .then((mod) => mod.ensureWarpBinaries())
      .catch((e) => { autoInstallPromise = null; throw e; });
  }
  try {
    await autoInstallPromise;
  } catch (e) {
    logWarpDiagnostic("INSTALL", `auto-install failed: ${String(e.message || e)}`);
  }
  wgcf = findBin("wgcf");
  wireproxy = findBin("wireproxy");
  if (!wgcf || !wireproxy) {
    const diagnosis = diagnoseBinaryMissing("warp", {
      binDir,
      setupCommand: "9router warp setup",
      envVars: "WARP_WGCF_PATH / WARP_WIREPROXY_PATH",
    });
    throwDiagnosis(diagnosis);
  }
  return { wgcf, wireproxy };
}

function run(bin, args, timeoutMs = 60 * 1000) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: dir, windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { }
      resolve({ code: 1, stdout: out, stderr: err || "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: 1, stdout: out, stderr: String(e.message || e) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout: out, stderr: err }); });
  });
}

// Egress identity as seen by the internet: fetch the Cloudflare trace through
// the given slot's wireproxy HTTP proxy. Returns the parsed trace even when
// WARP is off — readiness decides what counts as ready, and the diagnosis path
// needs to tell "trace answered, WARP not engaged" apart from "trace failed".
async function warpTrace(port) {
  const { ProxyAgent, request } = await import("undici");
  const dispatcher = new ProxyAgent(urlFor(port));
  const res = await request(TRACE_URL, { dispatcher, headersTimeout: 8000, bodyTimeout: 8000 });
  const text = await res.body.text();
  const kv = Object.fromEntries(text.split("\n").map((l) => l.split("=")).filter((p) => p.length === 2));
  return { ip: kv.ip || null, warp: kv.warp || "off" };
}

// Postconditions: resolves { ready, exited, lastError, lastTrace } and never
// rejects. `tunnel` is the exact child record spawned for this boot, so a
// foreign listener on the same port can never fake readiness.
async function waitReady(port, deadlineMs = READY_TIMEOUT_MS, tunnel = null) {
  const deadline = Date.now() + deadlineMs;
  let lastProbeError = null;
  let lastTrace = null;
  while (Date.now() < deadline) {
    // Our child for this slot exiting mid-wait (e.g. port already bound by
    // another process) must fail fast, not ride a foreign listener to fake success.
    if (tunnel ? state.tunnels.get(port) !== tunnel : !state.tunnels.has(port)) {
      return { ready: false, exited: true, lastError: lastProbeError, lastTrace };
    }
    try {
      const trace = await warpTrace(port);
      lastTrace = trace;
      if (trace.warp === "on" || trace.warp === "plus") {
        return { ready: true, trace, lastError: null, lastTrace };
      }
      lastProbeError = null;
    } catch (error) {
      lastProbeError = error;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ready: false, exited: false, lastError: lastProbeError, lastTrace };
}

// wgcf needs one Address line per family; its profile already carries both.
function writeWireproxyConf(port) {
  fs.writeFileSync(confPathFor(port), `WGConfig = ${PROFILE_CONF}\n\n[http]\nBindAddress = 127.0.0.1:${port}\n`);
}

// Move both slots to a free consecutive port pair. Only called when the active
// slot failed with a port conflict and no tunnel is serving traffic on it;
// currently-registered sibling tunnels are excluded so a draining stream is
// never cut (it gets reaped by the normal retire path after the move).
// Returns false when no free pair exists.
async function relocateToFreePorts() {
  const occupied = [...state.tunnels.keys()];
  const pair = await findFreePorts(DEFAULT_PROXY_PORT, { count: 2, exclude: occupied });
  if (!pair) return false;
  const previous = slotPorts();
  stopChild(state.activePort);
  state.basePort = pair[0];
  state.activePort = pair[0];
  log("RECOVER", `relocated WARP slots ${previous.join("/")} → ${pair.join("/")}`);
  return true;
}

function spawnChild(port, wireproxy) {
  const child = spawn(wireproxy, ["-c", confPathFor(port), "-s"], { cwd: dir, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  const tunnel = { child, startedAt: new Date().toISOString(), stderr: "", exit: null };
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    tunnel.stderr = `${tunnel.stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
  });
  child.on("error", (error) => {
    const current = state.tunnels.get(port);
    if (!current || current.child !== child) return;
    tunnel.exit = { error, code: error?.code ?? null, signal: null, stderr: stderrTail(tunnel.stderr) };
    state.tunnels.delete(port);
    logWarpDiagnostic("WIREPROXY_SPAWN", error, { port, stderr: stderrTail(tunnel.stderr) });
  });
  child.on("close", (code, signal) => {
    const t = state.tunnels.get(port);
    if (!t || t.child !== child) return;
    tunnel.exit = { code, signal, stderr: stderrTail(tunnel.stderr) };
    state.tunnels.delete(port);
    logWarpDiagnostic("WIREPROXY_EXIT", `wireproxy[${port}] exited (code=${code ?? "?"} signal=${signal ?? "-"})`, {
      port,
      code,
      signal,
      stderr: stderrTail(tunnel.stderr),
    });
    // Only the active slot auto-restarts; a draining/retired slot is expected to
    // die (we kill it deliberately) and must not resurrect itself.
    if (port === state.activePort) scheduleRestart(port);
  });
  state.tunnels.set(port, tunnel);
  return tunnel;
}

function stopChild(port) {
  const t = state.tunnels.get(port);
  if (!t) return;
  state.tunnels.delete(port);
  try { t.child.kill(); } catch { }
}

// Reschedule a fresh wireproxy spawn after an unexpected active-slot exit.
// Single-flight per slot: if a restart is already pending or in progress, don't stack.
function scheduleRestart(port) {
  if (restartTimers.has(port) || state.starting || state.tunnels.has(port)) return;
  const timer = setTimeout(async () => {
    restartTimers.delete(port);
    if (port !== state.activePort || state.starting || state.tunnels.has(port)) return;
    try {
      await startActiveWithRecovery();
    } catch (e) {
      logWarpDiagnostic("RESTART", `auto-restart [${port}] failed: ${String(e.message || e)}`, {
        port,
        code: e.code,
        diagnosis: e.diagnosis || state.lastDiagnosis,
      });
    }
  }, RESTART_DELAY_MS);
  restartTimers.set(port, timer);
  if (timer.unref) timer.unref();
}

// A crashed/restarted 9router leaves a wireproxy orphaned and still bound to a
// slot's port, which would make every later start silently serve the OLD
// identity. Kill only processes whose command line carries THIS slot's conf,
// so any sibling slot (and any foreign wireproxy) survives. The legacy A/B
// conf names are matched too so an orphan from an older 9router is reaped
// instead of triggering a needless port relocation after upgrade.
async function killStaleWireproxy(port) {
  if (/['";`$]/.test(dir)) return; // odd data dir → skip rather than inject
  const confs = [confPathFor(port)];
  // Legacy slot-letter conf names only ever belonged to the default port pair.
  if (port === DEFAULT_PROXY_PORT) confs.push(path.join(dir, "wireproxy-A.conf"));
  if (port === DEFAULT_PROXY_PORT + 1) confs.push(path.join(dir, "wireproxy-B.conf"));
  try {
    const { execFile } = await import("node:child_process");
    for (const conf of confs) {
      if (process.platform === "win32") {
        await new Promise((resolve) => {
          execFile(
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `Get-CimInstance Win32_Process -Filter "Name='wireproxy.exe'" | ` +
                `Where-Object { $_.CommandLine -like '*${conf}*' } | ` +
                `ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
            ],
            { windowsHide: true },
            () => resolve()
          );
        });
      } else {
        await new Promise((resolve) => {
          execFile("pkill", ["-f", conf], () => resolve());
        });
      }
    }
  } catch { }
}

async function registerNewAccount() {
  // wgcf refuses to overwrite an existing account file; back it up so a
  // failed registration can restore the working /64 instead of leaving us
  // with no account at all. (The running old tunnel keeps its identity in
  // memory, so overwriting the on-disk account here is safe for cutover.)
  const backup = `${ACCOUNT_TOML}.bak`;
  const hadAccount = fs.existsSync(ACCOUNT_TOML);
  if (hadAccount) fs.copyFileSync(ACCOUNT_TOML, backup);
  if (fs.existsSync(ACCOUNT_TOML)) fs.rmSync(ACCOUNT_TOML);

  const { wgcf } = await ensureRuntime();
  const reg = await run(wgcf, ["register", "--accept-tos"]);
  if (reg.code !== 0 || !fs.existsSync(ACCOUNT_TOML)) {
    if (hadAccount && fs.existsSync(backup)) {
      fs.copyFileSync(backup, ACCOUNT_TOML);
    }
    return { ok: false, error: (reg.stderr || reg.stdout || "wgcf register failed").trim().slice(0, 300) };
  }
  return { ok: true };
}

async function generateProfile() {
  const { wgcf } = await ensureRuntime();
  const gen = await run(wgcf, ["generate"]);
  if (gen.code !== 0 || !fs.existsSync(PROFILE_CONF)) {
    return { ok: false, error: (gen.stderr || gen.stdout || "wgcf generate failed").trim().slice(0, 300) };
  }
  return { ok: true };
}

function throwDiagnosis(diagnosis) {
  state.lastDiagnosis = diagnosis;
  throw diagnosisError(diagnosis);
}

// Bring a tunnel up on a slot using whatever identity is currently on disk.
// (No registration here — the caller decides whether to rotate the identity first.)
async function bootTunnel(port) {
  const { wireproxy } = await ensureRuntime();
  writeWireproxyConf(port);
  await killStaleWireproxy(port);
  // Probe after the stale-child reap: wireproxy runs with -s and prints nothing
  // about a failed bind, so a busy port has to be detected before spawning.
  const portState = await waitForPortFree(port, { timeoutMs: 2500 });
  if (portState === "in-use" || portState === "permission") {
    const diagnosis = portState === "in-use"
      ? diagnosePortInUse("warp", [port], { envVar: "WARP_PROXY_PORT" })
      : diagnosePermission("warp", port);
    const error = diagnosisError(diagnosis);
    logWarpDiagnostic("READINESS", error, { port, diagnosis });
    state.lastDiagnosis = diagnosis;
    throw error;
  }
  const tunnel = spawnChild(port, wireproxy);
  const outcome = await waitReady(port, READY_TIMEOUT_MS, tunnel);
  if (!outcome.ready) {
    const exit = tunnel.exit;
    stopChild(port);
    const diagnosis = diagnoseWarpReadiness({
      port,
      timeoutSeconds: Math.round(READY_TIMEOUT_MS / 1000),
      outcome,
      exit,
    });
    const error = diagnosisError(diagnosis);
    logWarpDiagnostic("READINESS", error, { port, code: exit?.code ?? error.code, diagnosis });
    state.lastDiagnosis = diagnosis;
    throw error;
  }
  const trace = outcome.trace;
  state.lastIp = trace.ip;
  state.lastError = null;
  state.lastDiagnosis = null;
  // A boot on the *active* slot replaces whatever identity is serving new
  // traffic; a boot on the inactive slot during a hop must not move the
  // active identity until the cutover below decides to keep it.
  if (port === state.activePort) noteActiveEgress(trace.ip);
  log("START", `tunnel up via ${urlFor(port)} | egress ${trace.ip}`);
  return trace;
}

// Record the egress IP now serving new traffic. Bumps identitySeq only when
// the IP actually changed: a heal restart reuses the same wgcf profile, so it
// keeps the same identity (same seq, same IP) rather than looking like a hop.
function noteActiveEgress(ip) {
  if (!ip) return;
  if (state.activeIp !== ip) {
    state.identitySeq += 1;
    state.activeIp = ip;
    state.activeSince = new Date().toISOString();
  }
}

async function start(port) {
  if (!fs.existsSync(ACCOUNT_TOML)) {
    const reg = await registerNewAccount();
    if (!reg.ok) throwDiagnosis(diagnoseWgcfFailure("register", reg.error));
  }
  if (!fs.existsSync(PROFILE_CONF)) {
    const gen = await generateProfile();
    if (!gen.ok) throwDiagnosis(diagnoseWgcfFailure("generate", gen.error));
  }
  return await bootTunnel(port);
}

// Boot the active slot, auto-relocating once when the failure is a port
// conflict. Returns true on a live tunnel; throws the diagnosis otherwise.
async function startActiveWithRecovery() {
  try {
    await start(state.activePort);
    return true;
  } catch (e) {
    const diagnosis = e?.diagnosis || state.lastDiagnosis;
    if (diagnosis?.action !== "relocate_port") throw e;
    log("RECOVER", `active slot failed with port conflict — relocating and retrying`);
    if (!(await relocateToFreePorts())) {
      throwDiagnosis(diagnosis);
    }
    await start(state.activePort);
    return true;
  }
}

// Single-flight so concurrent pool resolutions don't spawn two active tunnels.
export async function ensureStarted() {
  // A heal restart owns the slot right now: wait for its readiness verdict
  // instead of routing to the child it just killed (or racing a second boot).
  if (state.healing && (await state.healing) && state.tunnels.has(state.activePort)) return true;
  if (state.tunnels.has(state.activePort)) return true;
  if (state.starting) return await state.starting;
  state.starting = startActiveWithRecovery()
    .then(() => true)
    .catch((e) => {
      state.lastError = String(e.message || e);
      logWarpDiagnostic("START", `failed: ${state.lastError}`, {
        port: state.activePort,
        code: e.code,
        diagnosis: e.diagnosis || state.lastDiagnosis,
      });
      return false;
    })
    .finally(() => { state.starting = null; });
  return await state.starting;
}

/**
 * Restart the active slot in place after a request observed a transport
 * failure through it.
 *
 * Preconditions: `port` is the slot the failed request rode. Postconditions:
 * the returned promise resolves true only when a restarted tunnel passed
 * its readiness probe; false when no restart was attempted or it failed.
 * Never rejects. Side effects: kills and respawns the active slot's
 * wireproxy child; concurrent callers share the single in-flight attempt.
 *
 * Why same-slot restart instead of a hop: the failing tunnel's sockets are
 * already broken, so preserving them (the hop's blue-green guarantee) buys
 * nothing, and restarting in place keeps the registered identity/egress
 * instead of burning a new account per failure. A hop remains the tool for
 * limit errors, where the tunnel itself is healthy.
 * Why no-op when the child is absent: a missing child is a boot problem,
 * already owned by ensureStarted()/scheduleRestart — restarting here would
 * just race them.
 */
export function healWarpAfterTransportFailure(port) {
  if (port == null || port !== state.activePort) return Promise.resolve(false);
  if (state.healing) return state.healing;
  if (state.starting || !state.tunnels.has(port)) return Promise.resolve(false);
  if (Date.now() - state.lastHealAt < HEAL_COOLDOWN_MS) return Promise.resolve(false);
  state.lastHealAt = Date.now();
  // Remove/kill synchronously, before any await: a concurrent ensureStarted()
  // must never observe the stale child and route to it mid-restart.
  stopChild(port);
  state.healing = (async () => {
    try {
      await startActiveWithRecovery();
      log("HEAL", `tunnel[${state.activePort}] restarted after transport failure | egress ${state.lastIp}`);
      return true;
    } catch (e) {
      state.lastError = String(e.message || e);
      logWarpDiagnostic("HEAL_RESTART", `heal restart [${port}] failed: ${state.lastError}`, {
        port,
        code: e.code,
        diagnosis: e.diagnosis || state.lastDiagnosis,
      });
      return false;
    } finally {
      state.healing = null;
    }
  })();
  return state.healing;
}

// Compare network blocks the way openhop does: IPv6 /64, IPv4 /24.
export function sameBlock(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(":") && b.includes(":")) {
    return a.split(":").slice(0, 4).join(":") === b.split(":").slice(0, 4).join(":");
  }
  if (!a.includes(":") && !b.includes(":")) {
    return a.split(".").slice(0, 3).join(".") === b.split(".").slice(0, 3).join(".");
  }
  return false;
}

/**
 * Rotate the outbound identity WITHOUT tearing down the active tunnel.
 * Registers a fresh WARP account (→ fresh IPv6 /64) into the *inactive* slot,
 * brings it up, and — only once ready — flips `activePort` to it so new traffic
 * follows the fresh identity while in-flight requests keep draining the old one.
 * Cloudflare sometimes hands back the same block (openhop's keeper has the
 * same quirk), so retry the registration a couple of times. If no fresh block
 * is obtained, the old slot simply stays active (it was never stopped).
 * Returns { ok, ip?, samePrefix?, error? }.
 */
export async function hop({ force = false, cooldownMs = HOP_COOLDOWN_MS } = {}) {
  if (!force && Date.now() - state.lastHopAt < cooldownMs) {
    return { ok: false, error: `cooldown (${Math.ceil((cooldownMs - (Date.now() - state.lastHopAt)) / 1000)}s)` };
  }
  state.lastHopAt = Date.now();

  const oldPort = state.activePort;
  const newPort = slotPorts()[1 - slotPorts().indexOf(oldPort)];
  // Free the target slot in case a sibling is still draining on it; otherwise
  // the bind below would hit EADDRINUSE. This is the one (rare) case where a
  // back-to-back hop within the drain window can cut an old in-flight stream.
  stopChild(newPort);

  const oldIp = state.lastIp;
  let last = { ok: false, error: "no attempt" };

  for (let attempt = 1; attempt <= 3; attempt++) {
    const reg = await registerNewAccount();
    if (!reg.ok) {
      const diagnosis = diagnoseWgcfFailure("register", reg.error);
      last = { ok: false, error: reg.error, diagnosis: summarizeDiagnosis(diagnosis) };
      logWarpDiagnostic("HOP_REGISTRATION", reg.error, { port: newPort, attempt, diagnosis });
      break;
    }

    const gen = await generateProfile();
    if (!gen.ok) {
      const diagnosis = diagnoseWgcfFailure("generate", gen.error);
      last = { ok: false, error: gen.error, diagnosis: summarizeDiagnosis(diagnosis) };
      logWarpDiagnostic("HOP_PROFILE", gen.error, { port: newPort, attempt, diagnosis });
      break;
    }

    let trace;
    try {
      trace = await bootTunnel(newPort);
    } catch (e) {
      const diagnosis = e.diagnosis || state.lastDiagnosis || null;
      last = { ok: false, error: String(e.message || e), diagnosis: summarizeDiagnosis(diagnosis) };
      logWarpDiagnostic("HOP_TUNNEL", last.error, { port: newPort, attempt, code: e.code, diagnosis });
      break;
    }

    state.hops += 1;
    state.lastIp = trace.ip;
    state.lastError = null;
    const fresh = !sameBlock(oldIp, trace.ip);
    last = { ok: true, ip: trace.ip, samePrefix: !fresh };
    if (fresh) {
      log("HOP", `egress ${oldIp || "?"} → ${trace.ip} (fresh block ✓)`);
      break;
    }
    log("HOP", `attempt ${attempt}/3 got the same block (${trace.ip}) — re-registering`);
  }

  if (last.ok && !last.samePrefix) {
    // Cutover: the fresh identity now serves new traffic; the old slot drains.
    state.activePort = newPort;
    noteActiveEgress(last.ip);
    scheduleRetire(oldPort);
    log("HOP", `cutover active ${urlFor(oldPort)} → ${urlFor(newPort)} (old drains on in-flight)`);
  } else {
    // No usable fresh identity (failed, or same block every time). The old slot
    // was never stopped, so it simply stays active. Discard the throwaway one.
    stopChild(newPort);
    state.lastError = !last.ok ? last.error : "same egress block — kept prior identity";
    log("HOP", `cutover skipped (${state.lastError}); keeping active ${urlFor(oldPort)}`);
  }
  return last;
}

// Reap a retired slot once it stops serving in-flight traffic (refcount 0),
// with a hard backstop so a stuck stream can't pin it indefinitely.
function scheduleRetire(port) {
  if (retireTimers.has(port)) return;
  const timer = setTimeout(() => {
    retireTimers.delete(port);
    if (port !== state.activePort) reapTunnel(port);
  }, RETIRE_TIMEOUT_MS);
  if (timer.unref) timer.unref();
  retireTimers.set(port, timer);
}

function reapTunnel(port) {
  if (port === state.activePort || !state.tunnels.has(port)) return;
  const t = retireTimers.get(port);
  if (t) { clearTimeout(t); retireTimers.delete(port); }
  stopChild(port);
  state.refs.delete(port);
  log("REAP", `tunnel[${port}] drained, reaped`);
}

// Refcount of in-flight requests riding a slot. A slot is only killed once its
// count drains to zero — this is what keeps a hop from resetting open streams.
export function acquireWarpPort(port) {
  if (port == null) return;
  state.refs.set(port, (state.refs.get(port) || 0) + 1);
}

export function releaseWarpPort(port) {
  if (port == null) return;
  const n = Math.max(0, (state.refs.get(port) || 0) - 1);
  state.refs.set(port, n);
  if (n === 0) reapTunnel(port);
}

// Active-slot URL/port: what *new* traffic should follow after a cutover.
// Consumers (connectionProxy, etc.) read these instead of the DB-stored URL,
// which is just a "this is the WARP pool" marker.
export function getActiveWarpPort() {
  return state.activePort;
}

/**
 * Immutable snapshot of the egress identity currently serving new traffic.
 * Preconditions: none. Postconditions: returns a plain object (never throws);
 * `ip`/`since` may be null before the first successful boot. Callers must take
 * this *before* the request is dispatched: a concurrent hop can change the
 * active slot mid-flight, and the snapshot then correctly describes what was
 * selected.
 */
export function getActiveEgress() {
  return {
    type: "warp",
    port: state.activePort,
    identitySeq: state.identitySeq,
    ip: state.activeIp,
    since: state.activeSince,
  };
}

export function getActiveWarpUrl() {
  return urlFor(state.activePort);
}

// Returns the active WARP slot this credential should ride, or null when it is
// not bound to an active warp pool. Pairs with acquireWarpPort/releaseWarpPort.
export async function activeWarpPortFor(credentials) {
  const poolId = credentials?.providerSpecificData?.connectionProxyPoolId;
  if (!poolId) return null;
  const { getProxyPoolById } = await import("@/models");
  const pool = await getProxyPoolById(poolId).catch(() => null);
  if (!pool || pool.type !== "warp" || pool.isActive === false) return null;
  return state.activePort;
}

export async function stop() {
  for (const port of slotPorts()) stopChild(port);
  for (const t of restartTimers.values()) clearTimeout(t);
  for (const t of retireTimers.values()) clearTimeout(t);
  restartTimers.clear();
  retireTimers.clear();
  state.tunnels.clear();
  state.refs.clear();
  log("STOP", "wireproxy stopped");
}

export function getStatus() {
  const active = state.tunnels.get(state.activePort);
  return {
    running: !!active,
    pid: active?.child?.pid || null,
    startedAt: active?.startedAt || null,
    activePort: state.activePort,
    activeProxyUrl: urlFor(state.activePort),
    // Backward-compatible field: the live URL consumers actually route through.
    proxyUrl: urlFor(state.activePort),
    drainingPorts: [...state.tunnels.keys()].filter((p) => p !== state.activePort),
    inflight: Object.fromEntries([...state.refs.entries()].filter(([, n]) => n > 0)),
    hops: state.hops,
    lastHopAt: state.lastHopAt ? new Date(state.lastHopAt).toISOString() : null,
    healing: !!state.healing,
    lastHealAt: state.lastHealAt ? new Date(state.lastHealAt).toISOString() : null,
    lastIp: state.lastIp,
    lastError: state.lastError,
    diagnosis: summarizeDiagnosis(state.lastDiagnosis),
    identitySeq: state.identitySeq,
    identitySince: state.activeSince,
    dataDir: dir,
  };
}

/**
 * On-demand fix for the dashboard: clear the last failure, start the active
 * slot (with port relocation), and report the result.
 *
 * Postconditions: resolves { ok: true, ip, port } on a live tunnel, or
 *   { ok: false, error, diagnosis } with the root-cause diagnosis. Never rejects.
 */
export async function recover() {
  state.lastDiagnosis = null;
  state.lastError = null;
  const ok = await ensureStarted();
  if (ok) {
    return { ok: true, ip: state.lastIp, port: state.activePort };
  }
  const diagnosis = state.lastDiagnosis || diagnoseWarpReadiness({ port: state.activePort });
  return { ok: false, error: state.lastError || formatDiagnosis(diagnosis), diagnosis: summarizeDiagnosis(diagnosis) };
}

// Errors that a fresh /64 can plausibly fix. 429 covers OpenCode Free's
// FreeUsageLimitError and generic rate limits; the text rules catch providers
// that phrase the limit without a 429.
export function isLimitLike(status, errorText) {
  if (status === 429) return true;
  const t = String(errorText || "").toLowerCase();
  return /usage limit|rate limit|too many requests/.test(t);
}

/**
 * Hook for the chat loop: did this request fail with a limit error on a
 * connection whose proxy pool is an active warp pool with autoHop on, and are
 * hops left for this request? If so, rotate the identity and tell the caller
 * to retry the same connection.
 */
export async function maybeHopRetry(credentials, result, hopsUsed) {
  const poolId = credentials?.providerSpecificData?.connectionProxyPoolId;
  if (!poolId) return false;

  const { getProxyPoolById } = await import("@/models");
  const pool = await getProxyPoolById(poolId).catch(() => null);
  if (!pool || pool.type !== "warp" || pool.isActive === false) return false;
  if (pool.autoHop === false) return false;

  const maxHops = Number(pool.maxHops) > 0 ? Number(pool.maxHops) : DEFAULT_MAX_HOPS;
  if (hopsUsed >= maxHops) return false;
  if (!isLimitLike(result?.status, result?.error)) return false;

  const name = credentials.connectionName || credentials.connectionId;
  log("HOP", `limit (${result.status}) on ${name}, hop ${hopsUsed + 1}/${maxHops}`);
  const r = await hop();
  return r.ok && !r.samePrefix;
}
